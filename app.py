import argparse
import json
import logging
import os
import re
import threading
import uuid
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from file_tools import MAX_UPLOAD_BYTES, build_file, extract_text, safe_name, split_file_blocks
from governance_docs import build_audit_trail, build_work_steps


ROOT = Path(__file__).resolve().parent
MAX_REQUEST_BYTES = 3_000_000
MAX_DRAIN_BYTES = 50_000_000
MAX_MESSAGE_CHARS = 200_000
MAX_STORED_FILES = 100
MAX_ASSUMPTIONS = 100
MAX_GUIDELINES = 50
MAX_GUIDELINE_CHARS = 300_000
API_POSTS = ("/api/chat", "/api/extract", "/api/export", "/api/suggest-rules")
DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
EXPORTS = {
    "audit": (build_audit_trail, "governance-audit-trail.docx"),
    "steps": (build_work_steps, "work-steps.docx"),
}
GOVERNANCE_INSTRUCTIONS = """
GOVERNANCE. Follow these rules in every reply:
- If the answer depends on an assumption that is not in GOVERNANCE ASSUMPTIONS, do not guess. Ask for it with a block whose info string is `assumption`, containing one JSON object: {"category":"...","question":"...","options":["...","..."]}. Give 2 to 4 realistic options, with placeholders in square brackets where a figure is needed. Write at most two such blocks, and give the answer once the assumptions are known.
- Cite only the guideline documents and assumptions you actually used, as [G1] and [A1]. Do not cite ones you did not use.
- When you give an answer, add exactly one block whose info string is `audit`, containing one JSON object: {"steps":["..."],"examples":[{"note":"...","source":"..."}]}. steps are 3 to 8 short steps in order showing how you reached the answer (inputs, formula, checks). examples are up to 3 worked examples or public references that validate the calculation. Use only sources you are confident exist, and write "source not verified" otherwise. Leave the audit block out when you only ask for an assumption.
- Keep this audit detail out of the answer itself; it is recorded in the Word file.
"""
GOVERNANCE_BLOCK = re.compile(r"^```(assumption|audit)[ \t]*\n(.*?)^```[ \t]*$", re.M | re.S)
FILE_OUTPUT_INSTRUCTIONS = """
When the user asks for a file (Excel, Word, PowerPoint, PDF, CSV, text or JSON), put it in a fenced block whose info string is `file:<filename>`, one block per file. Always close the block with a line containing only ``` . If the file would be long, use fewer rows rather than cutting it off.
- .xlsx: {"sheets":[{"name":"Sheet1","title":"Optional heading","rows":[["Header","Amount"],["Item A",100],["Total","=SUM(B2:B2)"]],"formats":{"B":"#,##0.00"},"charts":[{"type":"column","title":"Chart title","x_column":"A","y_columns":["B"],"x_title":"Item","y_title":"Amount"}]}]}
  Excel rules: make the file formula-driven. Enter only source inputs as values. Write every total, subtotal, average, ratio, growth, percentage and check as a formula string starting with "=" that refers to the cells (for example "=B2*C2" or "=SUM(B2:B10)"). Do not hard-code results. Keep the header as the first row of rows. Put a total row last and start its first cell with "Total". When a title is given, the header is on row 3 and the data starts on row 4, so write formula cell references to match. Chart types: "column", "bar" (horizontal), "line", "pie" (one y column). Use column letters for x_column and y_columns. Give every chart a title, x_title and y_title (not for pie). Add a chart whenever the data compares values, shows a trend or shows shares. Use "formats" for number formats such as "0.0%" or "#,##0".
- .docx or .pdf: {"blocks":[{"type":"heading","text":"..."},{"type":"paragraph","text":"..."},{"type":"bullets","items":["..."]},{"type":"table","rows":[["..."]]}]}
- .pptx: {"slides":[{"title":"...","bullets":["..."]}]}
- .csv, .txt, .md, .json: the exact file contents.
Outside the block, write one plain sentence describing the file. Do not write placeholder text in brackets or parentheses about a file (such as "[Excel file]" or "(file attached)"); the app shows the download link itself.
"""
FILE_STORE = OrderedDict()
FILE_STORE_LOCK = threading.Lock()
FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/rules.md": ("rules.md", "text/markdown; charset=utf-8"),
}
PROVIDERS = {
    "gemini": ("Gemini", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"),
    "openai": ("OpenAI", "https://api.openai.com/v1/chat/completions"),
    "claude": ("Claude", "https://api.anthropic.com/v1/messages"),
}
logger = logging.getLogger(__name__)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def provider_error(exc, name, key):
    detail = ""
    try:
        body = json.loads(exc.read(20_000))
        error = body.get("error", body) if isinstance(body, dict) else {}
        message = error.get("message") if isinstance(error, dict) else error
        if isinstance(message, str):
            detail = " " + message.replace(key, "[key]")[:300]
    except (ValueError, UnicodeError, OSError, AttributeError):
        pass
    return RuntimeError(f"{name} returned HTTP {exc.code}.{detail} Check your model name, API key and account limits.")


def text_field(value, limit, name, required=False):
    if value is None or value == "":
        if required:
            raise ValueError(f"{name} is required.")
        return ""
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError(f"{name} must be text under {limit} characters.")
    return value.strip()


def governance_text(data):
    assumptions = data.get("assumptions") or []
    guidelines = data.get("guidelines") or []
    if not isinstance(assumptions, list) or len(assumptions) > MAX_ASSUMPTIONS:
        raise ValueError(f"Use up to {MAX_ASSUMPTIONS} assumptions.")
    if not isinstance(guidelines, list) or len(guidelines) > MAX_GUIDELINES:
        raise ValueError(f"Use up to {MAX_GUIDELINES} guideline documents.")
    parts = []
    if assumptions:
        lines = [
            "GOVERNANCE ASSUMPTIONS. Treat these as given unless the user changes them. "
            "When an answer depends on one, cite it by its ID, such as [A1]."
        ]
        for index, item in enumerate(assumptions, start=1):
            if not isinstance(item, dict):
                raise ValueError("Each assumption must be an object.")
            ident = text_field(item.get("id"), 20, "Assumption ID") or f"A{index}"
            category = text_field(item.get("category"), 80, "Assumption category")
            statement = text_field(item.get("statement"), 1000, "Assumption statement", required=True)
            value = text_field(item.get("value"), 300, "Assumption value")
            rationale = text_field(item.get("rationale"), 600, "Assumption rationale")
            line = f"- [{ident}]"
            if category:
                line += f" ({category})"
            line += f" {statement}"
            if value:
                line += f" Value: {value}."
            if rationale:
                line += f" Basis: {rationale}"
            lines.append(line)
        parts.append("\n".join(lines))
    if guidelines:
        lines = [
            "GUIDELINE REFERENCES. Base answers on these documents where they apply, cite them as [G1] etc., "
            "and say so when they do not cover the question."
        ]
        total = 0
        for index, item in enumerate(guidelines, start=1):
            if not isinstance(item, dict):
                raise ValueError("Each guideline must be an object.")
            ident = text_field(item.get("id"), 20, "Guideline ID") or f"G{index}"
            name = text_field(item.get("name"), 200, "Guideline name") or f"Guideline {index}"
            body = text_field(item.get("text"), MAX_GUIDELINE_CHARS, "Guideline text")
            total += len(body)
            if total > MAX_GUIDELINE_CHARS:
                raise ValueError("Guideline documents together must be under 300,000 characters.")
            if body:
                lines.append(f"\n[{ident}] {name}:\n{body}")
        parts.append("\n".join(lines))
    return "\n\n".join(parts)


FILE_REQUEST = re.compile(
    r"\b(make|create|generate|give|produce|export|save|write|build|prepare|send|download)\b.{0,80}"
    r"\b(excel|xlsx|spreadsheet|workbook|word|docx|pdf|powerpoint|pptx|csv|file|slides?)\b",
    re.IGNORECASE | re.DOTALL,
)


def asks_for_file(payload):
    """True when the last user message clearly asks for a file."""
    messages = payload.get("messages") if isinstance(payload, dict) else None
    if not isinstance(messages, list) or not messages or not isinstance(messages[-1], dict):
        return False
    return bool(FILE_REQUEST.search(str(messages[-1].get("content") or "")))


def extract_governance(reply):
    """Split assumption and audit blocks out of a reply. Returns (clean_reply, prompts, audit)."""
    prompts = []
    audit = None
    for match in GOVERNANCE_BLOCK.finditer(reply):
        kind, body = match.group(1), match.group(2)
        try:
            data = json.loads(body)
        except ValueError:
            continue
        if not isinstance(data, dict):
            continue
        if kind == "assumption" and len(prompts) < 2:
            question = str(data.get("question") or "").strip()
            options = [str(item).strip()[:300] for item in (data.get("options") or []) if str(item).strip()][:4]
            if question and len(options) >= 2:
                prompts.append({
                    "category": str(data.get("category") or "General").strip()[:80],
                    "question": question[:600],
                    "options": options,
                })
        elif kind == "audit" and audit is None:
            steps = [str(item).strip()[:500] for item in (data.get("steps") or []) if str(item).strip()][:8]
            examples = []
            for item in (data.get("examples") or [])[:3]:
                if isinstance(item, dict) and str(item.get("note") or "").strip():
                    examples.append({
                        "note": str(item["note"]).strip()[:800],
                        "source": str(item.get("source") or "source not verified").strip()[:300],
                    })
            audit = {"steps": steps, "examples": examples}
    clean = GOVERNANCE_BLOCK.sub("", reply).strip()
    return clean, prompts, audit


def export_document(payload):
    kind = payload.get("kind") if isinstance(payload, dict) else None
    if kind not in EXPORTS:
        raise ValueError("Choose the audit trail or the work steps.")
    builder, name = EXPORTS[kind]
    return name, builder(payload)


def ask_model(data):
    if not isinstance(data, dict):
        raise ValueError("The request must be a JSON object.")
    provider = data.get("provider")
    model = data.get("model")
    rules = data.get("rules")
    messages = data.get("messages")
    if provider not in PROVIDERS:
        raise ValueError("Choose Gemini, OpenAI or Claude.")
    if not isinstance(model, str) or not model.strip() or len(model) > 200:
        raise ValueError("Enter a valid model name.")
    if not isinstance(rules, str) or not rules.strip() or len(rules) > 100_000:
        raise ValueError("Instructions are required and must be under 100,000 characters.")
    if not isinstance(messages, list) or not messages or len(messages) > 100:
        raise ValueError("Conversation must contain between 1 and 100 messages.")
    clean_messages = []
    for message in messages:
        if (
            not isinstance(message, dict)
            or message.get("role") not in ("user", "assistant")
            or not isinstance(message.get("content"), str)
            or not message["content"].strip()
            or len(message["content"]) > MAX_MESSAGE_CHARS
        ):
            raise ValueError("Conversation contains an invalid message.")
        clean_messages.append({"role": message["role"], "content": message["content"]})
    if clean_messages[-1]["role"] != "user":
        raise ValueError("The last message must be from the user.")

    key = read_key(provider, data)
    system_text = "\n\n".join(
        part for part in (rules, governance_text(data), GOVERNANCE_INSTRUCTIONS, FILE_OUTPUT_INSTRUCTIONS) if part
    )
    return call_provider(provider, model.strip(), key, system_text, clean_messages)


def read_key(provider, data):
    name = PROVIDERS[provider][0]
    key = data.get("apiKey")
    if not isinstance(key, str) or not key.strip():
        raise ValueError(f"Enter your {name} API key.")
    key = key.strip()
    if not key.isascii() or any(ord(char) < 33 or ord(char) > 126 for char in key):
        raise ValueError(f"The {name} API key is invalid.")
    return key


def call_provider(provider, model, key, system_text, clean_messages):
    name, url = PROVIDERS[provider]
    headers = {"Content-Type": "application/json"}
    if provider == "claude":
        headers["x-api-key"] = key
        headers["anthropic-version"] = "2023-06-01"
        body = {"model": model.strip(), "max_tokens": 8192, "system": system_text, "messages": clean_messages}
    else:
        headers["Authorization"] = "Bearer " + key
        body = {"model": model.strip(), "messages": [{"role": "system", "content": system_text}, *clean_messages]}

    request = Request(url, data=json.dumps(body).encode("utf-8"), headers=headers)
    try:
        with build_opener(NoRedirect).open(request, timeout=180) as response:
            result = json.load(response)
    except HTTPError as exc:
        raise provider_error(exc, name, key) from exc
    except (URLError, TimeoutError, OSError) as exc:
        raise RuntimeError(f"Could not reach {name}. Check your internet connection and network access.") from exc
    except (ValueError, UnicodeError) as exc:
        raise RuntimeError(f"{name} returned an invalid response.") from exc
    try:
        if provider == "claude":
            content = "".join(block["text"] for block in result["content"] if block.get("type") == "text")
        else:
            content = result["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError, AttributeError) as exc:
        raise RuntimeError(f"{name} returned an unexpected response.") from exc
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError(f"{name} returned an empty response.")
    return content


SUGGEST_RULES_INSTRUCTIONS = (
    "You turn a guideline document into rules for an assistant's rulebook. Read the guideline and propose "
    "up to 15 concise, actionable rules that the assistant should follow to comply with it. Do not repeat rules "
    "already in the current rulebook. Use only the guideline text you are given; it may be one part of a longer document. "
    "Reply with only a JSON array of strings, with no other text."
)
MAX_SUGGEST_GUIDELINE_CHARS = 40_000


def suggest_rules(data):
    if not isinstance(data, dict):
        raise ValueError("The request must be a JSON object.")
    provider = data.get("provider")
    model = data.get("model")
    current = data.get("rules", "")
    guideline = data.get("guideline")
    if provider not in PROVIDERS:
        raise ValueError("Choose Gemini, OpenAI or Claude.")
    if not isinstance(model, str) or not model.strip() or len(model) > 200:
        raise ValueError("Enter a valid model name.")
    if not isinstance(current, str) or len(current) > 100_000:
        raise ValueError("The current rulebook must be under 100,000 characters.")
    if not isinstance(guideline, dict) or not isinstance(guideline.get("text"), str) or not guideline["text"].strip():
        raise ValueError("The guideline is empty.")
    name = str(guideline.get("name", "guideline"))[:200]
    part = " ".join(str(guideline.get("part") or "").split())[:500]
    topic = " ".join(str(guideline.get("topic") or "").split())[:200]
    text = guideline["text"]
    if len(text) > MAX_SUGGEST_GUIDELINE_CHARS:
        raise ValueError(
            f"That part is {len(text):,} characters. Choose a part of up to {MAX_SUGGEST_GUIDELINE_CHARS:,} characters."
        )
    key = read_key(provider, data)
    label = f'Guideline "{name}"' + (f", part: {part}" if part else "")
    focus = f'Draft rules only for this topic: "{topic}". Ignore text that is not about it.\n\n' if topic else ""
    prompt = (
        f"Current rulebook:\n{current.strip() or '(empty)'}\n\n"
        f"{focus}{label}:\n{text}"
    )
    content = call_provider(provider, model.strip(), key, SUGGEST_RULES_INSTRUCTIONS, [{"role": "user", "content": prompt}])
    return parse_rule_list(content)


def parse_rule_list(content):
    match = re.search(r"\[.*\]", content, re.S)
    try:
        items = json.loads(match.group(0)) if match else None
    except ValueError:
        items = None
    if not isinstance(items, list):
        raise RuntimeError("The model did not return a list of rules. Try again.")
    rules = [item.strip()[:400] for item in items if isinstance(item, str) and item.strip()]
    return rules[:15]


class Handler(BaseHTTPRequestHandler):
    def send_json(self, status, data):
        payload = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(payload)

    def valid_host(self):
        port = self.server.server_address[1]
        local_hosts = (f"127.0.0.1:{port}", f"localhost:{port}")
        app_url = os.environ.get("DATABRICKS_APP_URL")
        if app_url:
            expected_host = urlsplit(app_url).netloc
            return self.headers.get("Host", "") in (expected_host, *local_hosts) or self.headers.get("X-Forwarded-Host", "") == expected_host
        return self.headers.get("Host", "") in local_hosts

    def do_GET(self):
        if not self.valid_host():
            self.send_error(403)
            return
        if self.path == "/health":
            self.send_json(200, {"status": "ok"})
            return
        if self.path.startswith("/files/"):
            with FILE_STORE_LOCK:
                stored = FILE_STORE.get(self.path[len("/files/"):])
            if stored is None:
                self.send_error(404)
                return
            name, content = stored
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", f'attachment; filename="{name}"')
            self.send_header("Content-Length", str(len(content)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(content)
            return
        entry = FILES.get(self.path)
        if entry is None:
            self.send_error(404)
            return
        content = (ROOT / entry[0]).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", entry[1])
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(content)

    def content_length(self):
        try:
            return max(int(self.headers.get("Content-Length", "0")), 0)
        except ValueError:
            return 0

    def drain_request(self, length):
        """Read and discard the request body before replying. Replying first and closing the socket
        with unread data makes the browser report a network error ("Failed to fetch") instead."""
        remaining = min(length, MAX_DRAIN_BYTES)
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)

    def do_POST(self):
        if self.path not in API_POSTS:
            self.send_json(404, {"error": "Not found."})
            return
        if not self.valid_origin():
            self.drain_request(self.content_length())
            self.send_json(403, {"error": "Invalid request origin."})
            return
        if self.path == "/api/extract":
            self.handle_extract()
            return
        length = self.content_length()
        if self.headers.get_content_type() != "application/json":
            self.drain_request(length)
            self.send_json(415, {"error": "Expected JSON."})
            return
        if length > MAX_REQUEST_BYTES:
            self.drain_request(length)
            self.send_json(413, {"error": "This request is too large to send. Remove or shorten a guideline or attachment, then try again."})
            return
        try:
            if length <= 0:
                raise ValueError("Request is empty.")
            payload = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeError) as exc:
            self.send_json(400, {"error": str(exc)})
            return
        if self.path == "/api/suggest-rules":
            try:
                rules = suggest_rules(payload)
            except ValueError as exc:
                self.send_json(400, {"error": str(exc)})
            except RuntimeError as exc:
                self.send_json(502, {"error": str(exc)})
            except Exception:
                logger.exception("Rule suggestion failed")
                self.send_json(500, {"error": "Unexpected server error. Check the terminal for details."})
            else:
                self.send_json(200, {"rules": rules})
            return
        document = answer = None
        try:
            if self.path == "/api/export":
                document = export_document(payload)
            else:
                answer = ask_model(payload)
        except (ValueError, UnicodeError) as exc:
            self.send_json(400, {"error": str(exc)})
            return
        except RuntimeError as exc:
            self.send_json(502, {"error": str(exc)})
            return
        except Exception:
            logger.exception("Unexpected request failure")
            self.send_json(500, {"error": "Unexpected server error. Check the terminal for details."})
            return
        if document is not None:
            self.send_document(*document)
            return
        reply, prompts, audit = extract_governance(answer)
        reply, blocks, cut_off = split_file_blocks(reply)
        files = []
        for name, body in blocks:
            try:
                content = build_file(name, body)
            except Exception as exc:
                logger.warning("Could not build %s: %s", name, exc)
                message = str(exc) if isinstance(exc, ValueError) else "Could not build this file. Ask the assistant to try again."
                files.append({"name": safe_name(name), "error": message})
                continue
            file_id = uuid.uuid4().hex
            with FILE_STORE_LOCK:
                FILE_STORE[file_id] = (safe_name(name), content)
                while len(FILE_STORE) > MAX_STORED_FILES:
                    FILE_STORE.popitem(last=False)
            files.append({"name": safe_name(name), "id": file_id, "url": f"/files/{file_id}"})
        for name in cut_off:
            logger.warning("File %s was cut off in the model reply", name)
            files.append({"name": safe_name(name), "error": "The file was cut off before it finished. Ask again for a shorter file."})
        if not blocks and not cut_off and asks_for_file(payload):
            logger.warning("The model did not return a requested file")
            files.append({"name": "File", "error": "The assistant did not return the file. Ask again."})
        self.send_json(200, {"reply": reply, "files": files, "prompts": prompts, "audit": audit})

    def send_document(self, name, content):
        self.send_response(200)
        self.send_header("Content-Type", DOCX_TYPE)
        self.send_header("Content-Disposition", f'attachment; filename="{name}"')
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)

    def valid_origin(self):
        origin = self.headers.get("Origin", "")
        app_url = os.environ.get("DATABRICKS_APP_URL")
        expected_origin = (
            f"{urlsplit(app_url).scheme}://{urlsplit(app_url).netloc}"
            if app_url
            else "http://" + self.headers.get("Host", "")
        )
        return self.valid_host() and origin == expected_origin

    def handle_extract(self):
        if not self.valid_host():
            self.send_json(403, {"error": "Invalid request origin."})
            return
        length = self.content_length()
        try:
            if length <= 0 or length > MAX_UPLOAD_BYTES:
                self.drain_request(length)
                raise ValueError("File is empty or larger than 10 MB.")
            name = unquote(self.headers.get("X-File-Name", "")) or "file"
            text = extract_text(name, self.rfile.read(length))
        except ValueError as exc:
            self.send_json(400, {"error": str(exc)})
            return
        except Exception:
            logger.exception("File extraction failed")
            self.send_json(400, {"error": "Could not read this file."})
            return
        self.send_json(200, {"name": safe_name(name), "text": text})


def main():
    parser = argparse.ArgumentParser(description="Run the actuarial agent with your own API key.")
    parser.add_argument("--host", default="0.0.0.0" if os.environ.get("DATABRICKS_APP_PORT") else "127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("DATABRICKS_APP_PORT", "8000")))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"App listening on {args.host}:{server.server_address[1]}. Press Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
