"""Read uploaded files into text and build files from the model's replies."""

import io
import json
import logging
import re
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

from docx import Document
from openpyxl import Workbook
from openpyxl.chart import BarChart, LineChart, PieChart, Reference
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.styles.numbers import BUILTIN_FORMATS, is_date_format
from openpyxl.utils import column_index_from_string, get_column_letter
from openpyxl.utils.datetime import from_excel
from pptx import Presentation
from pypdf import PdfReader
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

logger = logging.getLogger(__name__)

MAX_UPLOAD_BYTES = 10_000_000
MAX_EXTRACT_CHARS = 2_000_000
MAX_SPEC_CHARS = 1_000_000
MAX_BLOCKS = 2_000

TEXT_INPUT = {
    ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".xml", ".html", ".htm", ".yaml", ".yml",
    ".toml", ".ini", ".cfg", ".log", ".py", ".r", ".sql", ".js", ".ts", ".css", ".sas",
}
TEXT_OUTPUT = {".txt", ".md", ".csv", ".json"}
BUILDABLE = {".xlsx", ".docx", ".pptx", ".pdf"}
LEGACY = {".xls": ".xlsx", ".doc": ".docx", ".ppt": ".pptx"}

# A model reply block: ```file:<name>, then the content, then a closing fence.
FILE_BLOCK = re.compile(r"^[ \t]*```[ \t]*file:[ \t]*([^\n`]+?)[ \t]*\n(.*?)^[ \t]*```[ \t]*$", re.MULTILINE | re.DOTALL)
FILE_OPEN = re.compile(r"^[ \t]*```[ \t]*file:[ \t]*([^\n`]+?)[ \t]*$", re.MULTILINE)
# Lines such as "(Excel file attached)" or "[Word document]" that the model writes instead of a real link.
FILE_PLACEHOLDER = re.compile(
    r"^[ \t]*[\[(](?![^\n]*\]\()[^\n\])]*\b(file|excel|xlsx|word|docx|pdf|pptx|csv|attached|attachment|download)\b[^\n\])]*[\])][ \t]*$\n?",
    re.MULTILINE | re.IGNORECASE,
)


def safe_name(name):
    base = re.sub(r"[^A-Za-z0-9._ -]", "_", Path(name.strip()).name)[:100].strip(" .")
    return base or "file"


def extract_text(name, data):
    ext = Path(name).suffix.lower()
    if ext in LEGACY:
        raise ValueError(f"Old {ext} files aren't supported. Save it as {LEGACY[ext]} and attach again.")
    try:
        if ext in TEXT_INPUT:
            text = data.decode("utf-8-sig")
        elif ext in (".xlsx", ".xlsm"):
            text = _read_xlsx(data)
        elif ext == ".docx":
            text = _read_docx(data)
        elif ext == ".pptx":
            text = _read_pptx(data)
        elif ext == ".pdf":
            text = _read_pdf(data)
        else:
            # Any other format is read as text when it is plain text; binary files get a clear error.
            if b"\x00" in data[:8000]:
                raise ValueError(f"{name}: this is a binary file that can't be read as text. Save it as text, PDF, Word, Excel or PowerPoint.")
            text = data.decode("utf-8-sig")
    except ValueError:
        raise
    except Exception as exc:
        logger.exception("Could not read uploaded file %s", name)
        raise ValueError(f"Could not read {name}. Check that the file is not damaged or password-protected.") from exc
    if len(text) > MAX_EXTRACT_CHARS:
        text = text[:MAX_EXTRACT_CHARS] + "\n[Truncated: the file is too long to include in full.]"
    return text


XLSX_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
XLSX_RELS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
MAX_WIDE_ROW = 50  # rows wider than this, and mostly empty, list "A1=value" pairs instead of separators


def _column_letters(index):
    """0-based column index to letters: 0 -> A, 27 -> AB."""
    letters = ""
    index += 1
    while index:
        index, remainder = divmod(index - 1, 26)
        letters = chr(65 + remainder) + letters
    return letters


def _column_index(reference):
    """Column part of a cell reference, 0-based: "AB12" -> 27."""
    number = 0
    for char in reference:
        if not char.isalpha():
            break
        number = number * 26 + (ord(char.upper()) - 64)
    return number - 1


def _xlsx_shared_strings(archive):
    if "xl/sharedStrings.xml" not in archive.namelist():
        return []
    root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    strings = []
    for item in root.iter(XLSX_NS + "si"):
        pieces = []
        for child in item:
            if child.tag == XLSX_NS + "t":
                pieces.append(child.text or "")
            elif child.tag == XLSX_NS + "r":  # rich-text run
                pieces.extend(node.text or "" for node in child.iter(XLSX_NS + "t"))
        strings.append("".join(pieces))
    return strings


def _xlsx_date_styles(archive):
    """Indexes of the cell styles whose number format shows a date or time."""
    if "xl/styles.xml" not in archive.namelist():
        return set()
    root = ET.fromstring(archive.read("xl/styles.xml"))
    custom = {int(item.get("numFmtId")): item.get("formatCode", "") for item in root.iter(XLSX_NS + "numFmt")}
    styles = root.find(XLSX_NS + "cellXfs")
    if styles is None:
        return set()
    dates = set()
    for index, style in enumerate(styles.findall(XLSX_NS + "xf")):
        fmt_id = int(style.get("numFmtId", "0"))
        code = custom.get(fmt_id) or BUILTIN_FORMATS.get(fmt_id, "")
        if code and is_date_format(code):
            dates.add(index)
    return dates


def _xlsx_cell_text(cell, shared, date_styles):
    kind = cell.get("t", "n")
    if kind == "inlineStr":
        inline = cell.find(XLSX_NS + "is")
        return "".join(node.text or "" for node in inline.iter(XLSX_NS + "t")) if inline is not None else ""
    value = cell.find(XLSX_NS + "v")
    if value is None or value.text is None:
        return ""
    raw = value.text
    if kind == "s":
        index = int(raw)
        return shared[index] if 0 <= index < len(shared) else ""
    if kind in ("str", "e"):
        return raw
    if kind == "b":
        return "True" if raw.strip() == "1" else "False"
    try:
        number = float(raw)
        if int(cell.get("s", "0")) in date_styles:
            return str(from_excel(number))
    except (ValueError, OverflowError):
        return raw
    if number.is_integer() and "." not in raw and "e" not in raw.lower():
        return str(int(number))
    return str(number)


def _xlsx_row_text(row, shared, date_styles):
    cells = {}
    for position, cell in enumerate(row.findall(XLSX_NS + "c")):
        reference = cell.get("r")
        index = _column_index(reference) if reference else position
        text = _xlsx_cell_text(cell, shared, date_styles)
        if text != "":
            cells[index] = (reference or _column_letters(index), text)
    if not cells:
        return ""
    width = max(cells) + 1
    if width <= MAX_WIDE_ROW or len(cells) * 2 >= width:
        return " | ".join(cells[index][1] if index in cells else "" for index in range(width))
    return "; ".join(f"{label}={text}" for label, text in (cells[index] for index in sorted(cells)))


def _xlsx_lines(data):
    """Yield the text of each worksheet. Only rows and cells that exist in the file are read, so
    formatting far from the data (for example row 1048576) costs nothing."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = set(archive.namelist())
        shared = _xlsx_shared_strings(archive)
        date_styles = _xlsx_date_styles(archive)
        workbook = ET.fromstring(archive.read("xl/workbook.xml"))
        relations = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        targets = {relation.get("Id"): relation.get("Target", "") for relation in relations}
        for sheet in workbook.iter(XLSX_NS + "sheet"):
            target = targets.get(sheet.get(XLSX_RELS + "id"), "")
            path = target.lstrip("/") if target.startswith("/") else "xl/" + target
            if "worksheets/" not in path or path not in names:
                continue  # chart sheets and other non-worksheet parts have no rows
            yield f"## Sheet: {sheet.get('name', '')}"
            with archive.open(path) as handle:
                for _, row in ET.iterparse(handle):
                    if row.tag != XLSX_NS + "row":
                        continue
                    line = _xlsx_row_text(row, shared, date_styles)
                    row.clear()
                    if line:
                        yield line


def _read_xlsx(data):
    lines, size = [], 0
    for line in _xlsx_lines(data):
        lines.append(line)
        size += len(line) + 1
        if size > MAX_EXTRACT_CHARS:
            break  # the rest would be cut off by extract_text anyway
    return "\n".join(lines)


def _read_docx(data):
    document = Document(io.BytesIO(data))
    parts = [paragraph.text for paragraph in document.paragraphs]
    for table in document.tables:
        for row in table.rows:
            parts.append(" | ".join(cell.text for cell in row.cells))
    return "\n".join(parts)


def _read_pptx(data):
    presentation = Presentation(io.BytesIO(data))
    parts = []
    for number, slide in enumerate(presentation.slides, 1):
        parts.append(f"## Slide {number}")
        for shape in slide.shapes:
            if shape.has_text_frame:
                parts.append(shape.text_frame.text)
            if getattr(shape, "has_table", False) and shape.has_table:
                for row in shape.table.rows:
                    parts.append(" | ".join(cell.text for cell in row.cells))
    return "\n".join(parts)


def _read_pdf(data):
    reader = PdfReader(io.BytesIO(data))
    return "\n".join(page.extract_text() or "" for page in reader.pages)


def split_file_blocks(text):
    """Split a model reply into (clean_text, blocks, cut_off_names).

    blocks is a list of (name, body) for each complete file block. cut_off_names lists files whose
    block was started but never closed, which usually means the reply ran out of output space.
    The clean text has file blocks and placeholder lines removed.
    """
    blocks = [(match.group(1), match.group(2)) for match in FILE_BLOCK.finditer(text)]
    clean = FILE_BLOCK.sub("", text)
    cut_off = []
    opening = FILE_OPEN.search(clean)
    if opening:
        cut_off.append(opening.group(1))
        clean = clean[:opening.start()]
    clean = FILE_PLACEHOLDER.sub("", clean)
    clean = re.sub(r"\n{3,}", "\n\n", clean).strip()
    return clean, blocks, cut_off


def build_file(name, body):
    """Create file bytes from a file block. Raises ValueError with a user-facing message."""
    if len(body) > MAX_SPEC_CHARS:
        raise ValueError("The file content is too large.")
    ext = Path(name).suffix.lower()
    if ext in TEXT_OUTPUT:
        return body.encode("utf-8")
    if ext not in BUILDABLE:
        raise ValueError(f"Can't create {ext or 'files without an extension'} files.")
    try:
        spec = json.loads(body)
    except ValueError as exc:
        raise ValueError(f"{name}: the content is not valid JSON.") from exc
    if not isinstance(spec, dict):
        raise ValueError(f"{name}: the content must be a JSON object.")
    builders = {".xlsx": _build_xlsx, ".docx": _build_docx, ".pptx": _build_pptx, ".pdf": _build_pdf}
    return builders[ext](spec)


def _list_of(value, label, limit=MAX_BLOCKS):
    if not isinstance(value, list) or not value or len(value) > limit:
        raise ValueError(f"{label} must be a list with 1 to {limit} items.")
    return value


def _cell(value):
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


XLSX_FONT = "Arial"
XLSX_TEAL = "006E75"
XLSX_BAND = "EEF8F8"
XLSX_LINE = Side(style="thin", color="B7C9CB")
XLSX_BOX = Border(left=XLSX_LINE, right=XLSX_LINE, top=XLSX_LINE, bottom=XLSX_LINE)
CHART_TYPES = {"column", "bar", "line", "pie"}


def _xlsx_column(value, width, label):
    """Accept a column letter ("B") or number (2) and return a 1-based index inside the table."""
    try:
        index = int(value) if isinstance(value, int) else column_index_from_string(str(value).strip().upper())
    except ValueError as exc:
        raise ValueError(f"{label} must be a column letter such as A or B.") from exc
    if not 1 <= index <= width:
        raise ValueError(f"{label} must refer to a column in the table.")
    return index


def _xlsx_data_end(rows):
    """Index (into rows) of the last data row, stopping at a blank or 'Total' row."""
    last = 0
    for offset in range(1, len(rows)):
        first = str(rows[offset][0] if rows[offset] else "").strip().lower()
        if not first or first.startswith("total"):
            break
        last = offset
    return last


def _add_xlsx_chart(worksheet, chart_spec, header_row, rows, width, anchor_col, position):
    if not isinstance(chart_spec, dict):
        raise ValueError("Each chart must be an object.")
    kind = str(chart_spec.get("type", "column")).lower()
    if kind not in CHART_TYPES:
        raise ValueError(f"Chart type must be one of: {', '.join(sorted(CHART_TYPES))}.")
    last = _xlsx_data_end(rows)
    if last == 0:
        raise ValueError("A chart needs at least one data row under the header.")
    first_data, last_data = header_row + 1, header_row + last
    x_col = _xlsx_column(chart_spec.get("x_column", "A"), width, "Chart x_column")
    y_cols = chart_spec.get("y_columns") or []
    if not isinstance(y_cols, list) or not y_cols or (kind == "pie" and len(y_cols) != 1):
        raise ValueError("Chart y_columns must be a list of columns (one column for a pie chart).")

    if kind == "pie":
        chart = PieChart()
    elif kind == "line":
        chart = LineChart()
    else:
        chart = BarChart()
        chart.type = "bar" if kind == "bar" else "col"
    chart.title = str(chart_spec.get("title") or "")
    chart.style = 10
    if kind != "pie":
        chart.x_axis.title = str(chart_spec.get("x_title") or "")
        chart.y_axis.title = str(chart_spec.get("y_title") or "")
        # Newer Excel hides axes unless delete is explicitly False.
        chart.x_axis.delete = False
        chart.y_axis.delete = False
    for y_col in y_cols:
        y_idx = _xlsx_column(y_col, width, "Chart y_columns")
        chart.add_data(Reference(worksheet, min_col=y_idx, min_row=header_row, max_row=last_data), titles_from_data=True)
    chart.set_categories(Reference(worksheet, min_col=x_col, min_row=first_data, max_row=last_data))
    chart.width, chart.height = 18, 9
    worksheet.add_chart(chart, f"{get_column_letter(anchor_col)}{header_row + position * 20}")


def _build_xlsx(spec):
    sheets = _list_of(spec.get("sheets"), "Excel sheets", limit=20)
    workbook = Workbook()
    workbook.remove(workbook.active)
    for index, sheet in enumerate(sheets, 1):
        if not isinstance(sheet, dict):
            raise ValueError("Each Excel sheet must be an object.")
        rows = _list_of(sheet.get("rows"), "Excel rows", limit=50_000)
        if not all(isinstance(row, list) for row in rows):
            raise ValueError("Each Excel row must be a list.")
        width = max(len(row) for row in rows) or 1
        title = re.sub(r"[\[\]:*?/\\]", "_", str(sheet.get("name") or f"Sheet{index}"))[:31]
        worksheet = workbook.create_sheet(title)
        worksheet.sheet_view.showGridLines = False

        # With a heading, row 1 is the title, row 2 is blank and the table header is on row 3.
        header_row = 1
        heading = str(sheet.get("title") or "").strip()
        if heading:
            worksheet.cell(row=1, column=1, value=heading).font = Font(name=XLSX_FONT, size=16, bold=True, color=XLSX_TEAL)
            worksheet.row_dimensions[1].height = 28
            header_row = 3

        formats = sheet.get("formats") if isinstance(sheet.get("formats"), dict) else {}
        for offset, row in enumerate(rows):
            r = header_row + offset
            total = offset > 0 and str(row[0] if row else "").strip().lower().startswith("total")
            for col in range(1, width + 1):
                value = _cell(row[col - 1]) if col <= len(row) else None
                cell = worksheet.cell(row=r, column=col, value=value)
                cell.border = XLSX_BOX
                letter = get_column_letter(col)
                if offset == 0:
                    cell.font = Font(name=XLSX_FONT, size=11, bold=True, color="FFFFFF")
                    cell.fill = PatternFill("solid", fgColor=XLSX_TEAL)
                    cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
                    continue
                cell.font = Font(name=XLSX_FONT, size=10, bold=total)
                if offset % 2 == 0:
                    cell.fill = PatternFill("solid", fgColor=XLSX_BAND)
                if isinstance(value, bool) or value is None:
                    cell.alignment = Alignment(vertical="center")
                elif isinstance(value, (int, float)) or (isinstance(value, str) and value.startswith("=")):
                    cell.alignment = Alignment(horizontal="right", vertical="center")
                    cell.number_format = formats.get(letter) or ("#,##0" if isinstance(value, int) else "#,##0.00")
                else:
                    cell.alignment = Alignment(vertical="center", wrap_text=True)

        # Column widths from the longest visible value (formulas are estimated).
        for col in range(1, width + 1):
            longest = max(
                [12 if isinstance(row[col - 1], str) and row[col - 1].startswith("=") else len(str(row[col - 1]))
                 for row in rows if col <= len(row)],
                default=12,
            )
            worksheet.column_dimensions[get_column_letter(col)].width = min(max(12, longest + 3), 50)
        if len(rows) > 1:
            worksheet.freeze_panes = worksheet.cell(row=header_row + 1, column=1)

        for position, chart_spec in enumerate(sheet.get("charts") or []):
            _add_xlsx_chart(worksheet, chart_spec, header_row, rows, width, width + 2, position)
    buffer = io.BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def _build_docx(spec):
    document = Document()
    for block in _list_of(spec.get("blocks"), "Document blocks"):
        kind = block.get("type") if isinstance(block, dict) else None
        if kind == "heading":
            document.add_heading(str(block.get("text", "")), level=1)
        elif kind == "paragraph":
            document.add_paragraph(str(block.get("text", "")))
        elif kind == "bullets":
            for item in _list_of(block.get("items"), "Bullet items"):
                document.add_paragraph(str(item), style="List Bullet")
        elif kind == "table":
            rows = _list_of(block.get("rows"), "Table rows")
            width = max(len(row) for row in rows if isinstance(row, list))
            table = document.add_table(rows=len(rows), cols=width)
            table.style = "Table Grid"
            for r, row in enumerate(rows):
                for c, value in enumerate(row):
                    table.cell(r, c).text = "" if value is None else str(value)
        else:
            raise ValueError(f"Unknown document block type: {kind!r}.")
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _build_pptx(spec):
    presentation = Presentation()
    for slide_spec in _list_of(spec.get("slides"), "Slides", limit=200):
        if not isinstance(slide_spec, dict):
            raise ValueError("Each slide must be an object.")
        slide = presentation.slides.add_slide(presentation.slide_layouts[1])
        slide.shapes.title.text = str(slide_spec.get("title", ""))
        items = [str(item) for item in (slide_spec.get("bullets") or [])] or [""]
        frame = slide.placeholders[1].text_frame
        frame.text = items[0]
        for item in items[1:]:
            frame.add_paragraph().text = item
    buffer = io.BytesIO()
    presentation.save(buffer)
    return buffer.getvalue()


def _build_pdf(spec):
    styles = getSampleStyleSheet()
    story = []
    for block in _list_of(spec.get("blocks"), "Document blocks"):
        kind = block.get("type") if isinstance(block, dict) else None
        if kind == "heading":
            story.append(Paragraph(escape(str(block.get("text", ""))), styles["Heading2"]))
        elif kind == "paragraph":
            story.append(Paragraph(escape(str(block.get("text", ""))), styles["BodyText"]))
        elif kind == "bullets":
            for item in _list_of(block.get("items"), "Bullet items"):
                story.append(Paragraph("&bull; " + escape(str(item)), styles["BodyText"]))
        elif kind == "table":
            rows = _list_of(block.get("rows"), "Table rows")
            data = [[Paragraph(escape("" if v is None else str(v)), styles["BodyText"]) for v in row] for row in rows]
            table = Table(data, repeatRows=1)
            table.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.5, colors.grey)]))
            story.extend([table, Spacer(1, 8)])
        else:
            raise ValueError(f"Unknown document block type: {kind!r}.")
    buffer = io.BytesIO()
    SimpleDocTemplate(buffer, pagesize=A4).build(story)
    return buffer.getvalue()
