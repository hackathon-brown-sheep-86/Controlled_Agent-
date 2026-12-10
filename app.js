"use strict";

const $ = (id) => document.getElementById(id);
const provider = $("provider");
const model = $("model");
const rules = $("rules");
const form = $("chat-form");
const conversation = $("conversation");
const error = $("error");
let messages = [];
let busy = false;

function showError(message) {
  error.textContent = message;
  error.hidden = !message;
}

const PROVIDERS = {
  gemini: {
    label: "GEMINI API KEY",
    placeholder: "Google AI Studio API key",
    model: "gemini-3.8-flash",
    help: "Your instructions and chat are sent to Google Gemini. Free-tier keys have usage limits, and Google may use free-tier content to improve its products.",
  },
  openai: {
    label: "OPENAI API KEY",
    placeholder: "sk-...",
    model: "gpt-4o-mini",
    help: "Your instructions and chat are sent to OpenAI. API usage may be billed. If the model is unavailable, enter one from your OpenAI account.",
  },
  claude: {
    label: "CLAUDE API KEY",
    placeholder: "sk-ant-...",
    model: "claude-sonnet-5-5",
    help: "Your instructions and chat are sent to Anthropic. API usage is billed to your Anthropic account.",
  },
};

function updateProviderFields() {
  const settings = PROVIDERS[provider.value];
  model.value = settings.model;
  $("key-label").textContent = settings.label;
  $("api-key").placeholder = settings.placeholder;
  $("provider-help").textContent = settings.help;
}

provider.addEventListener("change", updateProviderFields);
updateProviderFields();

fetch("/rules.md").then((response) => {
  if (!response.ok) throw new Error("Could not load the starter rules.");
  return response.text();
}).then((text) => {
  if (!rules.value) rules.value = text;
}).catch((err) => showError(err.message));

$("file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  if (file.size > 100_000) {
    showError("Choose a Markdown file smaller than 100 KB.");
    event.target.value = "";
    return;
  }
  try {
    rules.value = await file.text();
    $("file-name").textContent = file.name;
    showError("");
  } catch {
    showError("Could not read the file. Please try again.");
  }
  event.target.value = "";
});

$("download").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([rules.value], {type: "text/markdown"}));
  const link = document.createElement("a");
  link.href = url;
  link.download = "agent-rules.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

const el = (tag, className) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
};

const TEX_SYMBOLS = {
  times: "×", cdot: "·", div: "÷", le: "≤", leq: "≤", ge: "≥", geq: "≥", approx: "≈", neq: "≠",
  sum: "Σ", prod: "∏", infty: "∞", Rightarrow: "⇒", rightarrow: "→", to: "→", pm: "±",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", sigma: "σ", mu: "μ", lambda: "λ", theta: "θ",
  ldots: "…", dots: "…", left: "", right: "", displaystyle: "", quad: " ", qquad: " ",
};

// Turns common LaTeX into readable plain text; no math library is used.
function cleanTex(source) {
  let text = source.replace(/\\\\/g, " ");
  for (let i = 0; i < 5; i++) {
    text = text
      .replace(/\\(?:text|textbf|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, "$1")
      .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, "($1) / ($2)")
      .replace(/\\sqrt\{([^{}]*)\}/g, "√($1)")
      .replace(/_\{([^{}]*)\}/g, "_$1")
      .replace(/\^\{([^{}]*)\}/g, "^$1");
  }
  return text
    .replace(/\\([A-Za-z]+)/g, (match, name) => (Object.prototype.hasOwnProperty.call(TEX_SYMBOLS, name) ? TEX_SYMBOLS[name] : match))
    .replace(/\\[,;:! ]/g, " ")
    .replace(/\\([%_{}$&#])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const INLINE_PATTERN = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\*[^*\s][^*\n]*?\*)|(\b_[^_\s][^_\n]*?_\b)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(\$[^$\n]*\\[^$\n]*\$)/g;

function appendInline(parent, text) {
  const pattern = new RegExp(INLINE_PATTERN.source, "g");
  let last = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parent.append(text.slice(last, match.index));
    const token = match[0];
    if (match[1]) {
      const code = el("code");
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (match[2]) {
      const strong = el("strong");
      appendInline(strong, token.slice(2, -2));
      parent.append(strong);
    } else if (match[3] || match[4]) {
      const em = el("em");
      appendInline(em, token.slice(1, -1));
      parent.append(em);
    } else if (match[5]) {
      const parts = /^\[([^\]]+)\]\((.+)\)$/.exec(token);
      const link = el("a");
      link.href = parts[2];
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = parts[1];
      parent.append(link);
    } else {
      const math = el("span", "math-inline");
      math.textContent = cleanTex(token.slice(1, -1));
      parent.append(math);
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) parent.append(text.slice(last));
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function startsBlock(lines, i) {
  const line = lines[i];
  return /^\s*(```|\$\$|>)/.test(line)
    || /^#{1,6}\s/.test(line)
    || LIST_ITEM.test(line)
    || /^\s*([-*_])\1{2,}\s*$/.test(line)
    || (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]));
}

function splitRow(line) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|")) row = row.slice(0, -1);
  return row.split("|").map((cell) => cell.trim());
}

function renderTable(lines, start) {
  const header = splitRow(lines[start]);
  const alignments = splitRow(lines[start + 1]).map((cell) => (cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : ""));
  const table = el("table");
  const headRow = el("tr");
  header.forEach((cell, index) => {
    const th = el("th");
    appendInline(th, cell);
    if (alignments[index]) th.style.textAlign = alignments[index];
    headRow.append(th);
  });
  const thead = el("thead");
  thead.append(headRow);
  table.append(thead);
  const body = el("tbody");
  let i = start + 2;
  while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
    const row = el("tr");
    splitRow(lines[i]).forEach((cell, index) => {
      const td = el("td");
      appendInline(td, cell);
      if (alignments[index]) td.style.textAlign = alignments[index];
      row.append(td);
    });
    body.append(row);
    i++;
  }
  table.append(body);
  const wrap = el("div", "table-wrap");
  wrap.append(table);
  return {node: wrap, next: i};
}

function renderList(lines, start) {
  const stack = [];
  let root = null;
  let i = start;
  while (i < lines.length) {
    const match = LIST_ITEM.exec(lines[i]);
    if (!match) {
      if (!lines[i].trim()) {
        let ahead = i + 1;
        while (ahead < lines.length && !lines[ahead].trim()) ahead++;
        if (ahead < lines.length && LIST_ITEM.test(lines[ahead])) {
          i = ahead;
          continue;
        }
        break;
      }
      if (/^\s+\S/.test(lines[i]) && stack.length && !startsBlock(lines, i)) {
        appendInline(stack[stack.length - 1].item, " " + lines[i].trim());
        i++;
        continue;
      }
      break;
    }
    const indent = match[1].replace(/\t/g, "    ").length;
    while (stack.length > 1 && stack[stack.length - 1].indent > indent) stack.pop();
    let level = stack[stack.length - 1];
    if (!level || level.indent < indent) {
      const ordered = /\d/.test(match[2]);
      const list = el(ordered ? "ol" : "ul");
      if (ordered) list.start = parseInt(match[2], 10);
      if (level) level.item.append(list);
      else root = list;
      level = {indent, list, item: null};
      stack.push(level);
    }
    const item = el("li");
    appendInline(item, match[3]);
    level.list.append(item);
    level.item = item;
    i++;
  }
  return {node: root, next: i};
}

function renderMarkdown(source) {
  const fragment = document.createDocumentFragment();
  const text = source
    .replace(/\r\n?/g, "\n")
    .replace(/\\[[\]]/g, () => "$$")
    .replace(/\\\((.+?)\\\)/g, (match, math) => cleanTex(math));
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++;
      const pre = el("pre");
      const codeNode = el("code");
      codeNode.textContent = code.join("\n");
      pre.append(codeNode);
      fragment.append(pre);
      continue;
    }
    if (/^\s*\$\$/.test(line)) {
      const parts = [];
      const rest = line.trim().slice(2);
      i++;
      if (rest.includes("$$")) {
        parts.push(rest.slice(0, rest.indexOf("$$")));
      } else {
        if (rest.trim()) parts.push(rest);
        while (i < lines.length && !lines[i].includes("$$")) parts.push(lines[i++]);
        if (i < lines.length) parts.push(lines[i++].split("$$")[0]);
      }
      const math = el("div", "math");
      math.textContent = cleanTex(parts.join(" "));
      fragment.append(math);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const node = el("h" + Math.min(heading[1].length + 2, 6));
      appendInline(node, heading[2]);
      fragment.append(node);
      i++;
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      fragment.append(el("hr"));
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quoted = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quoted.push(lines[i++].replace(/^\s*>\s?/, ""));
      const quote = el("blockquote");
      quote.append(renderMarkdown(quoted.join("\n")));
      fragment.append(quote);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1])) {
      const table = renderTable(lines, i);
      fragment.append(table.node);
      i = table.next;
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const list = renderList(lines, i);
      fragment.append(list.node);
      i = list.next;
      continue;
    }
    const paragraph = el("p");
    appendInline(paragraph, line.trim());
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      paragraph.append(el("br"));
      appendInline(paragraph, lines[i++].trim());
    }
    fragment.append(paragraph);
  }
  return fragment;
}

function addMessage(role, text) {
  $("welcome").hidden = true;
  const item = document.createElement("div");
  item.className = "message " + role;
  const label = document.createElement("div");
  label.className = "message-label";
  label.textContent = role === "user" ? "YOU" : "YOUR ASSISTANT";
  const content = document.createElement("div");
  content.className = "message-content";
  if (role === "assistant") {
    content.classList.add("rich");
    content.append(renderMarkdown(text));
  } else {
    content.textContent = text;
  }
  item.append(label, content);
  conversation.append(item);
  conversation.scrollTop = conversation.scrollHeight;
}

$("clear").addEventListener("click", () => {
  if (busy) return;
  messages = [];
  conversation.querySelectorAll(".message").forEach((item) => item.remove());
  $("welcome").hidden = false;
  showError("");
});

document.querySelectorAll(".suggestion").forEach((button) => {
  button.addEventListener("click", () => {
    $("prompt").value = button.childNodes[0].textContent.trim();
    $("prompt").focus();
  });
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const text = $("prompt").value.trim();
  if (!text) return;
  if (!rules.value.trim()) return showError("Add your instructions before sending a message.");
  if (!model.value.trim()) return showError("Enter a model name.");
  if (!$("api-key").value.trim()) return showError("Enter your " + PROVIDERS[provider.value].label.toLowerCase() + ".");
  showError("");
  busy = true;
  $("send").disabled = true;
  $("clear").disabled = true;
  $("send").textContent = "Thinking...";
  const next = [...messages, {role: "user", content: text}];
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        provider: provider.value,
        model: model.value,
        apiKey: $("api-key").value,
        rules: rules.value,
        messages: next,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The request failed.");
    addMessage("user", text);
    addMessage("assistant", result.reply);
    messages = [...next, {role: "assistant", content: result.reply}];
    $("prompt").value = "";
  } catch (err) {
    showError(err.message || "Could not reach the local app.");
  } finally {
    busy = false;
    $("send").disabled = false;
    $("clear").disabled = false;
    $("send").textContent = "Send message ↗";
  }
});
