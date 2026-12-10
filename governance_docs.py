"""Builds the two Word governance documents: the audit trail and the work steps."""

import io

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import RGBColor

MAX_ITEMS = 500
MAX_TEXT = 2000


def clean(value, limit=MAX_TEXT):
    if value is None:
        return ""
    return str(value).strip()[:limit]


def items(payload, key):
    value = payload.get(key)
    if not isinstance(value, list):
        return []
    return [item for item in value[:MAX_ITEMS] if isinstance(item, dict)]


def table(doc, headers, rows):
    grid = doc.add_table(rows=1, cols=len(headers))
    grid.style = "Table Grid"
    for cell, header in zip(grid.rows[0].cells, headers):
        cell.text = ""
        run = cell.paragraphs[0].add_run(header)
        run.bold = True
    for row in rows:
        cells = grid.add_row().cells
        for cell, value in zip(cells, row):
            cell.text = clean(value, 600) or "-"
    doc.add_paragraph()
    return grid


def new_document(title, subtitle):
    doc = Document()
    doc.add_heading(title, level=0)
    note = doc.add_paragraph(subtitle)
    note.runs[0].italic = True
    return doc


def header_facts(doc, payload):
    provider = clean(payload.get("provider"), 40) or "-"
    model = clean(payload.get("model"), 200) or "-"
    table(doc, ["Item", "Detail"], [
        ["Model provider", provider],
        ["Model name", model],
    ])


def build_audit_trail(payload):
    """One section per question: the steps taken, the assumptions and guidelines relied on, and the examples."""
    doc = new_document(
        "Governance audit trail",
        "One section per question. Each shows how the answer was reached, which assumptions and guideline "
        "documents it relied on, and examples used to check the calculation.",
    )
    header_facts(doc, payload)

    turns = items(payload, "turns")
    if not turns:
        doc.add_paragraph("No questions have been answered yet.")
    for number, turn in enumerate(turns, start=1):
        doc.add_heading(f"Question {number}", level=1)
        doc.add_paragraph(clean(turn.get("question"), 800) or "-")

        doc.add_heading("Steps", level=2)
        steps = [clean(s, 500) for s in (turn.get("steps") or [])[:MAX_ITEMS] if clean(s, 500)]
        if steps:
            for step in steps:
                doc.add_paragraph(step, style="List Number")
        else:
            doc.add_paragraph("No steps were recorded for this answer.")

        doc.add_heading("Assumptions relied on", level=2)
        assumptions = [a for a in (turn.get("assumptions") or []) if isinstance(a, dict)]
        if assumptions:
            table(doc, ["ID", "Category", "Assumption", "Value", "How it was set"], [
                [
                    clean(a.get("id"), 20),
                    clean(a.get("category"), 80),
                    clean(a.get("statement")),
                    clean(a.get("value"), 300),
                    clean(a.get("origin"), 40),
                ]
                for a in assumptions
            ])
        else:
            doc.add_paragraph("No assumptions were relied on for this answer.")

        doc.add_heading("Guideline references", level=2)
        guidelines = [g for g in (turn.get("guidelines") or []) if isinstance(g, dict)]
        if guidelines:
            table(doc, ["ID", "Document"], [[clean(g.get("id"), 20), clean(g.get("name"), 200)] for g in guidelines])
        else:
            doc.add_paragraph("No guideline documents were relied on for this answer.")

        doc.add_heading("Examples and notes (unverified)", level=2)
        examples = [e for e in (turn.get("examples") or []) if isinstance(e, dict)]
        if examples:
            table(doc, ["Example or note", "Source given by the assistant"], [
                [clean(e.get("note"), 800), clean(e.get("source"), 300) or "source not verified"]
                for e in examples
            ])
        else:
            doc.add_paragraph("No examples were given for this answer.")

        files = [clean(f, 200) for f in (turn.get("files") or []) if clean(f, 200)]
        if files:
            doc.add_paragraph("Files produced: " + ", ".join(files))

    return _save(doc)


# Work-trail stages, in the order they appear in the document. Each logged action belongs to one stage.
STAGES = ["Session", "Guidelines and rules", "Assumptions", "Questions and answers", "Exports", "Other"]


def stage_of(action):
    text = action.lower()
    if text.startswith("session"):
        return "Session"
    if text.startswith(("guideline", "rules")):
        return "Guidelines and rules"
    if text.startswith("assumption"):
        return "Assumptions"
    if text.startswith(("question", "answer", "stopped", "request failed")):
        return "Questions and answers"
    if text.startswith("exported"):
        return "Exports"
    return "Other"


def build_work_steps(payload):
    doc = new_document(
        "Work trail",
        "A record of the work done in this session, grouped by stage and numbered in the order it happened.",
    )
    steps = items(payload, "steps")
    if not steps:
        doc.add_paragraph("No steps have been recorded yet.")
        return _save(doc)

    grouped = {stage: [] for stage in STAGES}
    for step in steps:
        action = clean(step.get("action"), 120) or "-"
        grouped[stage_of(action)].append([action, clean(step.get("detail"), 800)])

    doc.add_heading("Summary", level=1)
    table(doc, ["Stage", "Steps"], [[stage, str(len(grouped[stage]))] for stage in STAGES if grouped[stage]])

    number = 0
    for index, stage in enumerate(STAGES, start=1):
        if not grouped[stage]:
            continue
        doc.add_heading(f"{index}. {stage}", level=1)
        rows = []
        for action, detail in grouped[stage]:
            number += 1
            rows.append([str(number), action, detail])
        table(doc, ["No.", "Action", "Detail"], rows)
    return _save(doc)


def _save(doc):
    for paragraph in doc.paragraphs:
        if paragraph.style.name.startswith("Title"):
            paragraph.alignment = WD_ALIGN_PARAGRAPH.LEFT
            for run in paragraph.runs:
                run.font.color.rgb = RGBColor(0x00, 0x6E, 0x75)
    buffer = io.BytesIO()
    doc.save(buffer)
    return buffer.getvalue()
