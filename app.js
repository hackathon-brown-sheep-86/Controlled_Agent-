"use strict";

const $ = (id) => document.getElementById(id);
const provider = $("provider");
const model = $("model");
const rules = $("rules");
const form = $("chat-form");
const conversation = $("conversation");
const error = $("error");
let messages = [];
let transcript = [];
let queue = [];
let attachments = [];
let running = null;
let paused = false;
let nextId = 1;
const FILE_BLOCK_DISPLAY = /^```file:([^\n`]+)\n[\s\S]*?^```[ \t]*$/gm;
const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 200000; // same limit as MAX_MESSAGE_CHARS in app.py

function showError(message) {
  error.textContent = message;
  error.hidden = !message;
}

// Reads a JSON reply. A failed request can come back with an empty or non-JSON body (for example
// from a proxy timeout), so this reports the HTTP status rather than a JSON parse error.
async function readReply(response) {
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (data && typeof data === "object" && response.ok) return data;
  if (data && typeof data === "object" && data.error) throw new Error(data.error);
  throw new Error("The app returned HTTP " + response.status + " without a readable reply. If the file is large, try a smaller one. Otherwise check the terminal for errors, then try again.");
}

const PROVIDERS = {
  gemini: {
    name: "Gemini",
    label: "GEMINI API KEY",
    placeholder: "Google AI Studio API key",
    model: "gemini-3.6-flash",
    help: "Your instructions and chat are sent to Google Gemini. Free-tier keys have usage limits, and Google may use free-tier content to improve its products.",
  },
  openai: {
    name: "OpenAI",
    label: "OPENAI API KEY",
    placeholder: "sk-...",
    model: "gpt-4o-mini",
    help: "Your instructions and chat are sent to OpenAI. API usage may be billed. If the model is unavailable, enter one from your OpenAI account.",
  },
  claude: {
    name: "Claude",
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
  renderStatus();
}).catch((err) => showError(err.message));

// Tidies an uploaded Markdown rulebook without changing its wording: normalises line endings and
// spacing, drops repeated blank lines and back-to-back duplicate headings, and adds a title if missing.
function tidyRulebook(source, fileName) {
  const original = source;
  let lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/[ \t]+$/, ""));
  const out = [];
  lines.forEach((line) => {
    if (line === "" && out[out.length - 1] === "") return;
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    const previous = out.filter((item) => item !== "").slice(-1)[0];
    if (heading && previous && previous.replace(/^#{1,6}\s+/, "") === heading[1] && /^#/.test(previous)) return;
    out.push(line);
  });
  const hasTitle = out.some((line) => /^#\s+\S/.test(line));
  if (!hasTitle) {
    const title = fileName.replace(/\.(md|markdown|txt)$/i, "").replace(/[-_]+/g, " ").trim() || "Rulebook";
    out.unshift("# " + title, "");
  }
  const text = out.join("\n").replace(/^\n+|\s+$/g, "") + "\n";
  return {text, changed: text !== original};
}

$("file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  if (file.size > 100_000) {
    showError("Choose a Markdown file smaller than 100 KB.");
    event.target.value = "";
    return;
  }
  try {
    const tidied = tidyRulebook(await file.text(), file.name);
    rules.value = tidied.text;
    renderStatus();
    $("file-name").textContent = file.name + (tidied.changed ? " (tidied)" : "");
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

// ---- Status line: shows the running task, or whether the platform is ready to chat ----
const statusBar = $("status");
const keyWarning = $("key-warning");
const apiKeyInput = $("api-key");
const activities = [];
let flashTimer = null;

function hasApiKey() {
  return apiKeyInput.value.trim() !== "";
}

function setStatus(kind, text, spinning = false) {
  statusBar.className = "status-bar " + kind;
  const mark = el("span", spinning ? "spinner" : "status-dot");
  mark.setAttribute("aria-hidden", "true");
  const label = el("span");
  label.textContent = text;
  statusBar.replaceChildren(mark, label);
}

function renderStatus() {
  keyWarning.hidden = hasApiKey();
  if (activities.length) {
    const extra = activities.length > 1 ? " (" + activities.length + " tasks running)" : "";
    setStatus("busy", activities[activities.length - 1].label + extra, true);
    return;
  }
  if (flashTimer) return;
  const problem = settingsProblem();
  if (problem) {
    setStatus("waiting", problem);
  } else {
    setStatus("ready", "Ready to chat · " + PROVIDERS[provider.value].name + " · " + model.value.trim());
  }
}

// Confirms an action that finishes instantly, such as appending rules.
function flashStatus(text) {
  clearTimeout(flashTimer);
  setStatus("success", text);
  flashTimer = setTimeout(() => {
    flashTimer = null;
    renderStatus();
  }, 4000);
}

// Registers a running task. Call the returned function when the task finishes.
function startActivity(label) {
  const item = {label};
  activities.push(item);
  renderStatus();
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    activities.splice(activities.indexOf(item), 1);
    renderStatus();
  };
}

function showKeyWarning(action = "drafting rules") {
  keyWarning.hidden = false;
  showError("Enter your " + PROVIDERS[provider.value].name + " API key in step 01 before " + action + ".");
  apiKeyInput.focus();
}

provider.addEventListener("change", renderStatus);
model.addEventListener("input", renderStatus);
apiKeyInput.addEventListener("input", renderStatus);
rules.addEventListener("input", renderStatus);
$("guideline-upload").addEventListener("click", (event) => {
  if (hasApiKey()) return;
  event.preventDefault();
  showKeyWarning("uploading a guideline");
});
renderStatus();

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

function addMessage(role, text, extras = {}, parent = conversation) {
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
    content.append(renderMarkdown(text.replace(FILE_BLOCK_DISPLAY, "").trim()));
  } else {
    content.textContent = text;
  }
  item.append(label, content);
  if (extras.fileNames && extras.fileNames.length) {
    const row = el("div", "file-links");
    extras.fileNames.forEach((name) => {
      const chip = el("span", "file-chip");
      chip.textContent = "📄 " + name;
      row.append(chip);
    });
    item.append(row);
  }
  if (extras.files && extras.files.length) {
    const row = el("div", "file-links");
    extras.files.forEach((file) => {
      if (file.error) {
        const chip = el("span", "file-chip error");
        chip.textContent = "⚠ " + file.name + ": " + file.error;
        row.append(chip);
      } else {
        const link = el("a", "file-chip");
        link.href = file.url;
        link.download = file.name;
        link.textContent = "↓ " + file.name;
        row.append(link);
      }
    });
    item.append(row);
  }
  if (extras.prompts && extras.prompts.length) {
    const group = {remaining: extras.prompts.length, chosen: []};
    extras.prompts.forEach((prompt) => item.append(assumptionCard(prompt, group)));
  }
  if (extras.turn) {
    item.append(auditPanel(extras.turn));
  }
  parent.append(item);
  conversation.scrollTop = conversation.scrollHeight;
  return item;
}

// An assumption the model needs. The user picks an option or types their own, and it is recorded.
// Cards from one reply share a group. When every card is answered, one follow-up asks the model
// to answer the original question using the chosen assumptions.
function assumptionCard(prompt, group) {
  const card = el("div", "prompt-card");
  const title = el("div", "prompt-title");
  title.textContent = "Assumption needed · " + prompt.category;
  const question = el("p", "prompt-question");
  question.textContent = prompt.question;
  const options = el("div", "prompt-options");
  const own = el("div", "prompt-own");
  const input = el("input");
  input.type = "text";
  input.placeholder = "Or type your own value";
  input.setAttribute("aria-label", "Type your own assumption");
  const confirm = el("button", "text-button");
  confirm.type = "button";
  confirm.textContent = "Confirm";
  own.append(input, confirm);
  const status = el("div", "prompt-status");
  card.append(title, question, options, own, status);

  const record = (value) => {
    const entry = addAssumption({category: prompt.category, statement: prompt.question, value, origin: "chat"});
    card.classList.add("answered");
    options.querySelectorAll("button").forEach((button) => { button.disabled = true; });
    input.disabled = true;
    confirm.disabled = true;
    status.textContent = "✓ Recorded " + entry.id + ": " + value;
    group.chosen.push(entry.id + " (" + prompt.category + "): " + prompt.question + " → " + value);
    group.remaining -= 1;
    if (group.remaining === 0) {
      sendFollowUp("Assumptions chosen: " + group.chosen.join("; ") + ". Now give the answer to my previous question using these assumptions. Show the figures, cite the assumption IDs you used, and include the audit block.");
    }
  };
  prompt.options.forEach((option) => {
    const button = el("button", "prompt-option");
    button.type = "button";
    button.textContent = option;
    button.addEventListener("click", () => record(option));
    options.append(button);
  });
  const submitOwn = () => {
    const value = input.value.trim();
    if (!value) return showError("Type a value or choose one of the options.");
    showError("");
    record(value);
  };
  confirm.addEventListener("click", submitOwn);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitOwn();
    }
  });
  return card;
}

function renderAttachments() {
  const box = $("attachments");
  box.replaceChildren();
  box.hidden = attachments.length === 0;
  attachments.forEach((file) => {
    const chip = el("span", "attach-chip " + file.status);
    const name = el("span");
    name.textContent = file.name + (file.status === "reading" ? " (reading…)" : file.status === "error" ? " (failed)" : "");
    const remove = el("button", "chip-remove");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "Remove " + file.name);
    remove.addEventListener("click", () => {
      attachments = attachments.filter((item) => item.id !== file.id);
      renderAttachments();
    });
    chip.append(name, remove);
    box.append(chip);
  });
}

async function addAttachments(files) {
  for (const file of files) {
    if (file.size > MAX_ATTACH_BYTES) {
      showError(file.name + " is larger than 10 MB.");
      continue;
    }
    const entry = {id: nextId++, name: file.name, status: "reading", text: ""};
    attachments.push(entry);
    renderAttachments();
    try {
      const response = await fetch("/api/extract", {
        method: "POST",
        headers: {"Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name)},
        body: file,
      });
      const result = await readReply(response);
      entry.text = result.text;
      entry.status = "ready";
    } catch (err) {
      entry.status = "error";
      showError(file.name + ": " + err.message);
    }
    renderAttachments();
  }
}

$("attach").addEventListener("change", async (event) => {
  const picked = [...event.target.files];
  event.target.value = "";
  const stop = startActivity("Reading " + picked.length + " attached file(s)…");
  await addAttachments(picked);
  stop();
});

function settingsProblem() {
  if (!hasApiKey()) return "Enter your " + PROVIDERS[provider.value].name + " API key in step 01 before sending a message.";
  if (!rules.value.trim()) return "Add your instructions before sending a message.";
  if (!model.value.trim()) return "Enter a model name.";
  return "";
}

// ---- Governance: assumptions asked in the chat, guidelines, and the work log ----
let assumptions = [];
let guidelines = [];
let steps = [];
let turnLog = [];
let nextAssumption = 1;
let nextGuideline = 1;
const CITATION = /\[G\d+\]/g;
const startedAt = new Date();

function timeNow() {
  return new Date().toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
}

function logStep(action, detail = "") {
  steps.push({action, detail: String(detail).slice(0, 1000)});
}

function addAssumption({category, statement, value, origin}) {
  const item = {
    id: "A" + nextAssumption++,
    category, statement, value, origin,
    active: true,
    addedAt: timeNow(),
  };
  assumptions.push(item);
  logStep("Assumption recorded (" + origin + ")", item.id + " " + category + ": " + statement + (value ? " = " + value : ""));
  return item;
}

function renderGuidelines() {
  const list = $("guideline-list");
  list.replaceChildren();
  guidelines.forEach((item) => {
    const row = el("li", "assumption-item");
    const body = el("div", "assumption-body");
    const title = el("strong");
    title.textContent = item.id;
    const name = el("span");
    name.textContent = item.name + " (" + item.text.length.toLocaleString() + " characters)";
    const partButton = el("button", "row-action");
    partButton.type = "button";
    partButton.textContent = "Make rules from a part…";
    partButton.addEventListener("click", async () => {
      if (!hasApiKey()) return showKeyWarning();
      const choice = await choosePart(item);
      if (choice) await suggestRules(partSource(item, choice));
    });
    body.append(title, name, partButton);
    const remove = el("button", "chip-remove");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "Remove guideline");
    remove.addEventListener("click", () => {
      guidelines = guidelines.filter((other) => other !== item);
      logStep("Guideline removed", item.id + " " + item.name);
      renderGuidelines();
    });
    row.append(body, remove);
    list.append(row);
  });
}

$("guideline-file").addEventListener("change", async (event) => {
  const files = [...event.target.files];
  event.target.value = "";
  if (!files.length) return;
  if (!hasApiKey()) return showKeyWarning("uploading a guideline");
  const added = [];
  const stopReading = startActivity("Reading guideline…");
  for (const file of files) {
    try {
      const response = await fetch("/api/extract", {
        method: "POST",
        headers: {"Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name)},
        body: file,
      });
      const result = await readReply(response);
      const item = {id: "G" + nextGuideline++, name: result.name || file.name, text: result.text};
      guidelines.push(item);
      added.push(item);
      logStep("Guideline added", item.id + " " + item.name);
    } catch (err) {
      showError(file.name + ": " + err.message);
    }
  }
  stopReading();
  renderGuidelines();
  for (const item of added) {
    const choice = await choosePart(item);
    if (choice) await suggestRules(partSource(item, choice));
  }
});

// ---- Choose the part of a guideline to draft rules from ----
const PART_MAX_CHARS = 40000; // same limit as MAX_SUGGEST_GUIDELINE_CHARS in app.py
const partDialog = $("part-dialog");
const partName = $("part-name");
const partStart = $("part-start");
const partEnd = $("part-end");
const partPreview = $("part-preview");
const partStatus = $("part-status");
const partUse = $("part-use");
const partWhole = $("part-whole");
let partItem = null;
let partDone = null;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Index of a heading in the guideline text, searching from a given index. A match at the start of a
// line is preferred. Returns -1 when the heading is not found.
function findHeading(text, heading, from) {
  const body = heading.trim().split(/\s+/).map(escapeRegExp).join("\\s+");
  for (const pattern of [new RegExp("^[ \\t]*" + body, "gim"), new RegExp(body, "gi")]) {
    pattern.lastIndex = from;
    const match = pattern.exec(text);
    if (match) return match.index;
  }
  return -1;
}

// The part the chooser would use right now. Throws an Error when a typed heading can't be found.
function currentPart() {
  const text = partItem.text;
  const selected = partPreview.value.slice(partPreview.selectionStart, partPreview.selectionEnd).trim();
  if (selected) return {text: selected, part: "selected text", describe: "your selected text"};
  const start = partStart.value.trim();
  const end = partEnd.value.trim();
  if (!start && !end) return {text: text.trim(), part: "", describe: "the whole guideline"};
  const from = start ? findHeading(text, start, 0) : 0;
  if (from < 0) throw new Error("The heading \"" + start + "\" was not found in this guideline.");
  let to = text.length;
  if (end) {
    to = findHeading(text, end, from + 1);
    if (to < 0) throw new Error("The heading \"" + end + "\" was not found after the start of the part.");
  }
  const part = text.slice(from, to).trim();
  if (!part) throw new Error("That part of the guideline is empty.");
  const range = (start ? "from \"" + start + "\"" : "from the start") + " " + (end ? "to \"" + end + "\"" : "to the end");
  return {text: part, part: range, describe: "the part " + range};
}

// Shows what the chooser will use, or why it can't be used.
function updatePartStatus() {
  let choice;
  try {
    choice = currentPart();
  } catch (err) {
    partStatus.textContent = err.message;
    partUse.disabled = true;
    return;
  }
  const size = choice.text.length;
  const tooLong = size > PART_MAX_CHARS;
  partStatus.textContent = tooLong
    ? "That is " + size.toLocaleString() + " characters, over the " + PART_MAX_CHARS.toLocaleString() + " limit. Select or type a smaller part."
    : "Will use " + choice.describe + ": " + size.toLocaleString() + " characters.";
  partUse.disabled = tooLong;
}

function finishPart(choice) {
  const done = partDone;
  partDone = null;
  partDialog.close();
  if (done) done(choice);
}

// Opens the part chooser for a guideline. Resolves with the chosen part, or null when cancelled.
function choosePart(item) {
  partItem = item;
  partName.textContent = item.id + " · " + item.name + " · " + item.text.length.toLocaleString() + " characters";
  partStart.value = "";
  partEnd.value = "";
  partPreview.value = item.text;
  partWhole.disabled = item.text.length > PART_MAX_CHARS;
  updatePartStatus();
  partDialog.showModal();
  return new Promise((resolve) => {
    partDone = resolve;
  });
}

partUse.addEventListener("click", () => {
  try {
    const choice = currentPart();
    if (choice.text.length <= PART_MAX_CHARS) finishPart(choice);
  } catch (err) {
    partStatus.textContent = err.message;
  }
});
partWhole.addEventListener("click", () => {
  if (partItem.text.length <= PART_MAX_CHARS) finishPart({text: partItem.text.trim(), part: "", describe: "the whole guideline"});
});
$("part-cancel").addEventListener("click", () => partDialog.close());
partDialog.addEventListener("close", () => {
  const done = partDone;
  partDone = null;
  if (done) done(null);
});
// Typing a heading replaces any text selected in the preview, so the most recent choice is the one used.
const headingTyped = () => {
  partPreview.setSelectionRange(0, 0);
  updatePartStatus();
};
partStart.addEventListener("input", headingTyped);
partEnd.addEventListener("input", headingTyped);
["select", "keyup", "mouseup"].forEach((type) => partPreview.addEventListener(type, updatePartStatus));

// ---- Rule suggestions from a guideline, reviewed in a popup before they are appended ----
const rulesDialog = $("rules-dialog");
const rulesSuggestions = $("rules-suggestions");
const rulesApply = $("rules-apply");
const rulesStatus = $("rules-dialog-text");
const rulesSpinner = $("rules-spinner");
const rulesRetry = $("rules-retry");
let pendingSuggestion = null;

function parseRuleLines(text) {
  return text.split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, "").trim())
    .filter(Boolean);
}

function suggestRules(source) {
  if (!hasApiKey()) {
    showKeyWarning();
    return Promise.resolve();
  }
  pendingSuggestion = {source, next: 0};
  rulesDialog.dataset.heading = source.heading;
  rulesSuggestions.value = "";
  rulesDialog.showModal();
  const closed = new Promise((resolve) => rulesDialog.addEventListener("close", resolve, {once: true}));
  runSuggestions();
  return closed;
}

function ruleKey(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

async function requestRules(source, batch) {
  let response;
  try {
    response = await fetch("/api/suggest-rules", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        provider: provider.value,
        model: model.value,
        apiKey: apiKeyInput.value.trim(),
        rules: rules.value,
        guideline: {name: source.name, part: batch.part || "", topic: source.topic || "", text: batch.text},
      }),
    });
  } catch {
    throw Object.assign(new Error("the connection to the app dropped. Check that python app.py is still running, then press Try again."), {connection: true});
  }
  const result = await readReply(response);
  return Array.isArray(result.rules) ? result.rules : [];
}

// Drafts rules one batch at a time. A failed batch stops the run, and Try again continues from it.
async function runSuggestions() {
  const run = pendingSuggestion;
  const source = run.source;
  const total = source.batches.length;
  rulesRetry.hidden = true;
  rulesSuggestions.disabled = true;
  rulesApply.disabled = true;
  rulesSpinner.hidden = false;
  // Start from what is already in the box, so a retry keeps the user's edits and does not repeat rules.
  const lines = rulesSuggestions.value.split("\n").map((line) => line.trim()).filter(Boolean);
  const seen = new Set(lines.map((line) => ruleKey(line.replace(/^-\s*/, "").replace(/\s*\(source: .*\)$/, ""))));
  const stop = startActivity("Drafting rule suggestions for " + source.scope + "…");
  try {
    while (run.next < total) {
      const batch = source.batches[run.next];
      const where = total > 1 ? "Batch " + (run.next + 1) + " of " + total + ": " : "";
      rulesStatus.textContent = where + "reading " + source.scope + " and drafting suggestions…";
      rulesSuggestions.value = lines.join("\n");
      const found = await requestRules(source, batch);
      for (const rule of found) {
        const key = ruleKey(rule);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        lines.push("- " + rule + (batch.sources ? " (source: " + batch.sources + ")" : ""));
      }
      run.next++;
      rulesSuggestions.value = lines.join("\n");
    }
    rulesStatus.textContent = lines.length
      ? "Review the " + lines.length + " suggestions below. Edit, delete, or add lines, then append."
      : "No suggestions came back. You can type rules manually.";
  } catch (err) {
    const stopped = total > 1 ? "Stopped at batch " + (run.next + 1) + " of " + total + ". " : "";
    rulesStatus.textContent = err.connection
      ? stopped + "Suggestions failed: " + err.message
      : stopped + "Suggestions failed: " + err.message + " You can still type rules manually.";
    rulesRetry.hidden = false;
  } finally {
    stop();
    rulesSpinner.hidden = true;
    rulesSuggestions.disabled = false;
    rulesApply.disabled = false;
    rulesSuggestions.focus();
  }
}

rulesApply.addEventListener("click", () => {
  const lines = parseRuleLines(rulesSuggestions.value);
  const heading = rulesDialog.dataset.heading || "## Rules from your guideline";
  const title = heading.replace(/^##\s*/, "");
  if (lines.length) {
    rules.value = rules.value.replace(/\s*$/, "") + "\n\n" + heading + "\n" + lines.map((rule) => "- " + rule).join("\n") + "\n";
    logStep("Rules appended", lines.length + " rule(s) under " + title);
    flashStatus("✓ Added " + lines.length + " rule(s) under " + title + " in your rulebook.");
  }
  rulesDialog.close();
});

$("rules-cancel").addEventListener("click", () => rulesDialog.close());
rulesRetry.addEventListener("click", () => {
  if (pendingSuggestion) runSuggestions();
});

// The rules source for a chosen part of one guideline.
function partSource(item, choice) {
  const label = choice.part ? ", part: " + choice.part : "";
  return {
    name: item.name,
    scope: item.id + " (" + item.name + ")" + label,
    heading: "## Rules from " + item.name + (choice.part ? " (part: " + choice.part + ")" : ""),
    batches: [{text: choice.text, part: choice.part}],
  };
}

// ---- Rules for a topic: find the matching sections in every guideline, then draft from the ticked ones ----
const STOP_WORDS = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have", "in", "is", "it", "its", "of", "on", "or", "that", "the", "their", "this", "to", "was", "were", "will", "with", "under", "about", "into", "all", "any", "each", "not", "can", "may", "should", "must", "shall", "when", "where", "which", "who", "what", "how"]);
const SECTION_MAX_CHARS = 12000; // longer sections are split into parts of this size
const BLOCK_CHARS = 4000; // documents without headings are split into blocks of about this size
const BATCH_MAX_CHARS = 40000; // same limit as MAX_SUGGEST_GUIDELINE_CHARS in app.py
const MAX_TOPIC_REQUESTS = 10; // one model request per batch
const MAX_DEFAULT_SECTIONS = 15;
const topicInput = $("topic-input");
const topicDialog = $("topic-dialog");
const topicList = $("topic-sections");
const topicStatus = $("topic-status");
const topicDraft = $("topic-draft");
let topicFound = [];
let topicQuery = "";

function wordsOf(text) {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
}

// A rough root for a word, so "reserves", "reserving" and "reserve" match each other.
function stem(word) {
  let root = word;
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (root.length - suffix.length >= 4 && root.endsWith(suffix)) {
      root = root.slice(0, -suffix.length);
      break;
    }
  }
  return root.length >= 4 && root.endsWith("e") ? root.slice(0, -1) : root;
}

// Map of stem to the word as typed, for the words in a topic.
function topicWords(topic) {
  const words = new Map();
  for (const word of wordsOf(topic)) {
    if (!words.has(stem(word))) words.set(stem(word), word);
  }
  return words;
}

function isHeadingLine(line) {
  const text = line.trim();
  if (!text || text.length > 100) return false;
  if (/^#{1,6}\s+\S/.test(text)) return true;
  if (/^\d+(\.\d+)*[.)]?\s+[A-Z]/.test(text) && !/[.,;:]$/.test(text)) return true;
  if (/^(section|chapter|article|part|appendix)\s+[\divxlc]+\b/i.test(text)) return true;
  return /^[A-Z][A-Z0-9 ,&\-:()/]{3,79}$/.test(text) && /[A-Z]{2,}\s+[A-Z]/.test(text);
}

// Splits text into blocks of about BLOCK_CHARS at paragraph breaks, titled by their first line.
function blocksOf(text) {
  const blocks = [];
  let current = "";
  for (const paragraph of text.split(/\n\s*\n/)) {
    if (current && current.length + paragraph.length > BLOCK_CHARS) {
      blocks.push(current.trim());
      current = "";
    }
    current += (current ? "\n\n" : "") + paragraph;
  }
  if (current.trim()) blocks.push(current.trim());
  return blocks.map((block, index) => ({title: block.split("\n")[0].trim().slice(0, 60) || "Block " + (index + 1), text: block}));
}

// Splits a section longer than SECTION_MAX_CHARS at paragraph breaks.
function splitLong(section) {
  if (section.text.length <= SECTION_MAX_CHARS) return [section];
  const parts = [];
  let current = "";
  for (let paragraph of section.text.split(/\n\s*\n/)) {
    while (paragraph.length > SECTION_MAX_CHARS) {
      if (current) {
        parts.push(current);
        current = "";
      }
      parts.push(paragraph.slice(0, SECTION_MAX_CHARS));
      paragraph = paragraph.slice(SECTION_MAX_CHARS);
    }
    const joined = current ? current + "\n\n" + paragraph : paragraph;
    if (joined.length > SECTION_MAX_CHARS) {
      parts.push(current);
      current = paragraph;
    } else {
      current = joined;
    }
  }
  if (current) parts.push(current);
  return parts.map((text, index) => ({title: section.title, part: index + 1, text}));
}

// Sections of one guideline: split at its headings, or into blocks when it has fewer than two.
function splitGuideline(item) {
  const lines = item.text.replace(/\r\n?/g, "\n").split("\n");
  const pieces = [];
  let headings = 0;
  let current = {title: "Introduction", lines: []};
  for (const line of lines) {
    if (isHeadingLine(line)) {
      headings++;
      if (current.lines.join("\n").trim()) pieces.push(current);
      current = {title: line.trim().replace(/^#+\s*/, "").slice(0, 80), lines: [line]};
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.join("\n").trim()) pieces.push(current);
  const sections = headings >= 2
    ? pieces.map((piece) => ({title: piece.title, text: piece.lines.join("\n").trim()}))
    : blocksOf(item.text.replace(/\r\n?/g, "\n"));
  return sections.flatMap(splitLong).map((section) => ({
    guideline: item.id,
    title: section.title,
    text: section.text,
    label: item.id + " · " + section.title + (section.part ? " (part " + section.part + ")" : ""),
    source: item.id + " · " + section.title,
  }));
}

// Scores each section by how often it uses the topic words. Rarer words and headings count for more.
function scoreSections(sections, words) {
  const counts = sections.map((section) => {
    const count = new Map();
    for (const word of [...wordsOf(section.title), ...wordsOf(section.text)]) {
      const key = stem(word);
      count.set(key, (count.get(key) || 0) + 1);
    }
    return count;
  });
  const documents = new Map();
  for (const count of counts) {
    for (const key of count.keys()) documents.set(key, (documents.get(key) || 0) + 1);
  }
  return sections.map((section, index) => {
    let score = 0;
    const matched = [];
    for (const [key, word] of words) {
      const hits = counts[index].get(key) || 0;
      if (!hits) continue;
      const weight = Math.log((sections.length + 1) / ((documents.get(key) || 0) + 1)) + 1;
      score += (1 + Math.log(hits)) * weight;
      matched.push(word);
    }
    return {...section, score, matched};
  });
}

// Packs the chosen sections, in document order, into batches of up to BATCH_MAX_CHARS each. Each batch
// names every section it contains once, whichever part of the section it holds.
function planBatches(sections) {
  const batches = [];
  let current = null;
  for (const section of sections) {
    if (!current || current.size + (current.texts.length ? 2 : 0) + section.text.length > BATCH_MAX_CHARS) {
      current = {texts: [], sources: new Set(), size: 0};
      batches.push(current);
    }
    current.size += (current.texts.length ? 2 : 0) + section.text.length;
    current.texts.push(section.text);
    current.sources.add(section.source);
  }
  return batches.map((batch) => {
    const sources = [...batch.sources].join("; ");
    return {text: batch.texts.join("\n\n"), part: sources, sources};
  });
}

function selectedTopicSections() {
  return topicFound.filter((section) => section.checked).sort((a, b) => a.order - b.order);
}

function updateTopicStatus() {
  const chosen = selectedTopicSections();
  const batches = planBatches(chosen);
  const size = chosen.reduce((sum, section) => sum + section.text.length, 0);
  if (!chosen.length) {
    topicStatus.textContent = topicFound.some((section) => section.matched.length)
      ? "Tick at least one section."
      : "No section mentions these words. Try other words, or tick sections yourself.";
  } else if (batches.length > MAX_TOPIC_REQUESTS) {
    topicStatus.textContent = "These sections need " + batches.length + " requests to the model; the limit is " + MAX_TOPIC_REQUESTS + ". Untick some sections.";
  } else {
    topicStatus.textContent = chosen.length + " section(s), " + size.toLocaleString() + " characters, " + batches.length + " request(s) to the model.";
  }
  topicDraft.disabled = !chosen.length || batches.length > MAX_TOPIC_REQUESTS;
}

function renderTopicList() {
  topicList.replaceChildren();
  for (const section of [...topicFound].sort((a, b) => b.score - a.score)) {
    const row = el("li");
    const box = el("input");
    box.type = "checkbox";
    box.checked = section.checked;
    box.setAttribute("aria-label", section.label);
    box.addEventListener("change", () => {
      section.checked = box.checked;
      updateTopicStatus();
    });
    const text = el("span", "topic-text");
    const title = el("strong");
    title.textContent = section.label;
    const detail = el("small");
    detail.textContent = section.text.length.toLocaleString() + " characters" + (section.matched.length ? " · matches: " + section.matched.join(", ") : " · no matches");
    text.append(title, detail);
    row.append(box, text);
    topicList.append(row);
  }
  updateTopicStatus();
}

$("topic-find").addEventListener("click", () => {
  const topic = topicInput.value.trim();
  if (!guidelines.length) return showError("Add a guideline first, then search it for a topic.");
  const words = topicWords(topic);
  if (!words.size) return showError("Type a topic with at least one meaningful word.");
  const sections = guidelines.flatMap(splitGuideline).map((section, order) => ({...section, order}));
  if (!sections.length) return showError("No text was found in the guidelines. A scanned PDF has no text to search.");
  showError("");
  topicFound = scoreSections(sections, words).map((section) => ({...section, checked: false}));
  const ranked = [...topicFound].sort((a, b) => b.score - a.score);
  const best = ranked[0].score;
  ranked
    .filter((section) => section.score > 0 && section.score >= 0.35 * best)
    .slice(0, MAX_DEFAULT_SECTIONS)
    .forEach((section) => (section.checked = true));
  topicQuery = topic;
  renderTopicList();
  topicDialog.showModal();
});

$("topic-all").addEventListener("click", () => {
  topicFound.forEach((section) => (section.checked = true));
  renderTopicList();
});
$("topic-none").addEventListener("click", () => {
  topicFound.forEach((section) => (section.checked = false));
  renderTopicList();
});
$("topic-cancel").addEventListener("click", () => topicDialog.close());
topicDraft.addEventListener("click", () => {
  const chosen = selectedTopicSections();
  const batches = planBatches(chosen);
  if (!chosen.length || batches.length > MAX_TOPIC_REQUESTS) return;
  topicDialog.close();
  logStep("Topic sections used", topicQuery + ": " + chosen.map((section) => section.label).join("; "));
  suggestRules({
    name: "Selected sections",
    topic: topicQuery,
    scope: "sections about \"" + topicQuery + "\"",
    heading: "## Rules: " + topicQuery,
    batches,
  });
});

// Guideline text sent with each chat message. The chat reads at most CHAT_GUIDELINE_CHARS in total, so long
// documents are cut to fit and the chat is told so. Topic rules still read the whole document.
const CHAT_GUIDELINE_CHARS = 300000; // same limit as MAX_GUIDELINE_CHARS in app.py
const CHAT_NOTE_CHARS = 200; // room kept for the short notes that stand in for text the chat does not get
function chatGuidelines() {
  let budget = CHAT_GUIDELINE_CHARS - CHAT_NOTE_CHARS * guidelines.length;
  return guidelines.map(({id, name, text}) => {
    if (text.length <= budget) {
      budget -= text.length;
      return {id, name, text};
    }
    if (budget > CHAT_NOTE_CHARS) {
      const kept = budget - CHAT_NOTE_CHARS;
      budget = 0;
      const note = "\n[Truncated for chat: the first " + kept.toLocaleString() + " of " + text.length.toLocaleString() + " characters are included.]";
      return {id, name, text: text.slice(0, kept) + note};
    }
    budget = 0;
    return {id, name, text: "[Not included in chat: the chat reads at most " + CHAT_GUIDELINE_CHARS.toLocaleString() + " characters of guidelines in total.]"};
  });
}

function activeAssumptions() {
  return assumptions.filter((item) => item.active).map(({id, category, statement, value, rationale}) => ({id, category, statement, value, rationale}));
}

function auditPanel(turn) {
  const wrap = el("div", "audit-wrap");
  const toggle = el("button", "audit-link");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  toggle.textContent = "View audit trail for this answer ▾";
  const panel = el("div", "audit-panel");
  panel.hidden = true;
  let built = false;
  toggle.addEventListener("click", () => {
    const open = panel.hidden;
    if (open && !built) {
      renderAuditPanel(panel, turn);
      built = true;
    }
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "Hide audit trail ▴" : "View audit trail for this answer ▾";
  });
  wrap.append(toggle, panel);
  return wrap;
}

function auditSection(parent, title, content) {
  const section = el("div", "audit-section");
  const heading = el("h4");
  heading.textContent = title;
  section.append(heading, content);
  parent.append(section);
}

function auditText(text) {
  const p = el("p");
  p.textContent = text || "-";
  return p;
}

function auditTable(headers, rows) {
  const table = el("table", "audit-table");
  const head = el("tr");
  headers.forEach((header) => {
    const th = el("th");
    th.textContent = header;
    head.append(th);
  });
  table.append(head);
  rows.forEach((row) => {
    const tr = el("tr");
    row.forEach((value) => {
      const td = el("td");
      td.textContent = value || "-";
      tr.append(td);
    });
    table.append(tr);
  });
  return table;
}

function renderAuditPanel(panel, turn) {
  const top = el("div", "audit-top");
  const title = el("strong");
  title.textContent = "Audit trail";
  const download = el("button", "file-chip audit-chip");
  download.type = "button";
  download.textContent = "↓ Download Word";
  download.addEventListener("click", () => exportDocument("audit", "audit for one answer", [turn]));
  top.append(title, download);
  panel.append(top);

  auditSection(panel, "Question", auditText(turn.question));

  if (turn.steps.length) {
    const list = el("ol");
    turn.steps.forEach((step) => {
      const li = el("li");
      li.textContent = step;
      list.append(li);
    });
    auditSection(panel, "Steps", list);
  } else {
    auditSection(panel, "Steps", auditText("No steps were recorded for this answer."));
  }

  auditSection(panel, "Assumptions relied on", turn.assumptions.length
    ? auditTable(["ID", "Category", "Assumption", "Value"], turn.assumptions.map((a) => [a.id, a.category, a.statement, a.value]))
    : auditText("No assumptions were relied on for this answer."));

  auditSection(panel, "Guideline references", turn.guidelines.length
    ? auditTable(["ID", "Document"], turn.guidelines.map((g) => [g.id, g.name]))
    : auditText("No guideline documents were relied on for this answer."));

  auditSection(panel, "Examples and notes (unverified)", turn.examples.length
    ? auditTable(["Example or note", "Source given by the assistant"], turn.examples.map((e) => [e.note, e.source || "source not verified"]))
    : auditText("No examples were given for this answer."));
}

function citedIds(text, pattern) {
  return [...new Set((text.match(pattern) || []).map((token) => token.slice(1, -1)))];
}

function recordTurn(item, reply, audit, relied) {
  const cited = citedIds(reply, CITATION);
  const turn = {
    question: item.text || "(files only)",
    steps: audit ? audit.steps : [],
    assumptions: relied.map(({id, category, statement, value, origin}) => ({id, category, statement, value, origin})),
    guidelines: guidelines.filter((g) => cited.includes(g.id)).map(({id, name}) => ({id, name})),
    examples: audit ? audit.examples : [],
    files: item.files.map((file) => file.name),
  };
  turnLog.push(turn);
  return turn;
}

function governanceDocPayload(kind, turns) {
  return {
    kind,
    provider: PROVIDERS[provider.value].label,
    model: model.value,
    guidelines: guidelines.map(({id, name, text}) => ({id, name, chars: text.length})),
    steps,
    turns,
  };
}

async function exportDocument(kind, label, turns = turnLog) {
  if (kind === "audit" && !turns.length) {
    return showError("No answers to audit yet. Send a question first.");
  }
  if (kind === "steps" && !steps.length) {
    return showError("No work steps yet.");
  }
  logStep("Exported " + label);
  const stopBuilding = startActivity("Preparing the " + label + " Word file…");
  try {
    const response = await fetch("/api/export", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(governanceDocPayload(kind, turns)),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || "Could not create the Word file.");
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = kind === "audit" ? "governance-audit-trail.docx" : "work-steps.docx";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showError("");
  } catch (err) {
    showError(err.message);
  } finally {
    stopBuilding();
  }
}

$("export-audit").addEventListener("click", () => exportDocument("audit", "audit trail"));
$("export-steps").addEventListener("click", () => exportDocument("steps", "work steps"));

// The conversation as Markdown, to attach to a new chat. It holds the questions and answers, the assumptions
// and guidelines they used, and file names. It leaves out the API key, the rulebook, and the text of
// guidelines and attachments.
function transcriptMarkdown() {
  const assumptionsUsed = new Map();
  const guidelinesCited = new Set();
  transcript.forEach((turn) => {
    turn.assumptions.forEach((item) => assumptionsUsed.set(item.id, item));
    turn.cited.forEach((id) => guidelinesCited.add(id));
  });
  const lines = [
    "# Rulebook chat transcript",
    "",
    "Attach this file in a new chat to continue from here. It holds the questions and answers, the assumptions and guidelines they used, and the names of attached or produced files. It does not include your API key, your rulebook, or the text of guidelines and attachments. Keep the same rulebook and guidelines loaded, or attach them again.",
    "",
  ];
  if (assumptionsUsed.size) {
    lines.push("## Assumptions used", "");
    for (const item of assumptionsUsed.values()) {
      lines.push("- **" + item.id + "** (" + item.category + "): " + item.statement + (item.value ? " = " + item.value : ""));
    }
    lines.push("");
  }
  if (guidelinesCited.size) {
    lines.push("## Guidelines cited", "");
    for (const id of guidelinesCited) {
      const guide = guidelines.find((item) => item.id === id);
      lines.push("- **" + id + "**" + (guide ? ": " + guide.name : ""));
    }
    lines.push("");
  }
  lines.push("## Conversation", "");
  transcript.forEach((turn, index) => {
    lines.push("### " + (index + 1) + ". You", "", turn.question || "(files only)", "");
    if (turn.files.length) lines.push("*Attached: " + turn.files.join(", ") + "*", "");
    lines.push("### " + (index + 1) + ". Assistant", "", turn.answer, "");
    if (turn.answerFiles.length) lines.push("*Produced: " + turn.answerFiles.join(", ") + "*", "");
  });
  return lines.join("\n");
}

$("export-chat").addEventListener("click", () => {
  if (!transcript.length) return showError("No conversation to download yet. Send a question first.");
  const url = URL.createObjectURL(new Blob([transcriptMarkdown()], {type: "text/markdown"}));
  const link = document.createElement("a");
  link.href = url;
  link.download = "rulebook-chat.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  logStep("Chat downloaded", transcript.length + " question(s)");
  flashStatus("✓ Chat saved as rulebook-chat.md. In a new chat, use 📎 Attach files to add it.");
});
renderGuidelines();
logStep("Session started");

function renderQueue() {
  const box = $("queue");
  box.replaceChildren();
  box.hidden = queue.length === 0;
  queue.forEach((item, index) => {
    const card = el("div", "queued-item" + (item.paused ? " paused" : ""));
    const head = el("div", "queued-head");
    const title = el("span");
    title.textContent = item.paused
      ? (item.note || "Paused. Edit and resume.")
      : index === 0 && running === null ? "Next" : "Queued " + (index + 1);
    head.append(title);
    const remove = el("button", "chip-remove");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "Remove queued message");
    remove.addEventListener("click", () => {
      queue = queue.filter((other) => other !== item);
      if (!queue.length) paused = false;
      renderQueue();
    });
    head.append(remove);
    const edit = el("textarea", "queued-text");
    edit.rows = 2;
    edit.value = item.text;
    edit.addEventListener("input", () => { item.text = edit.value; });
    card.append(head, edit);
    if (item.files.length) {
      const row = el("div", "file-links");
      item.files.forEach((file) => {
        const chip = el("span", "file-chip");
        chip.textContent = "📄 " + file.name;
        row.append(chip);
      });
      card.append(row);
    }
    if (item === queue[0] && paused) {
      const resume = el("button", "text-button");
      resume.type = "button";
      resume.textContent = "▶ Resume";
      resume.addEventListener("click", () => {
        paused = false;
        queue[0].paused = false;
        renderQueue();
        pump();
      });
      card.append(resume);
    }
    box.append(card);
  });
  $("send").textContent = running ? "Add to queue ↗" : "Send message ↗";
  $("clear").disabled = running !== null;
}

function contentFor(item) {
  return [item.text, ...item.files.map((file) => "--- Attached file: " + file.name + " ---\n" + file.text)]
    .filter(Boolean)
    .join("\n\n");
}

function pauseWith(item, note, message) {
  item.paused = true;
  item.note = note;
  paused = true;
  queue.unshift(item);
  showError(message);
  renderQueue();
}

function sendFollowUp(text) {
  queue.push({id: nextId++, text, files: [], paused: false});
  renderQueue();
  pump();
}

async function pump() {
  if (running || paused || !queue.length) return;
  const item = queue[0];
  const problem = settingsProblem();
  if (problem) {
    pauseWith(item, "Not sent. Fix the setting, then resume.", problem);
    return;
  }
  queue.shift();
  showError("");
  const controller = new AbortController();
  const pending = el("div", "pending-turn");
  addMessage("user", item.text, {fileNames: item.files.map((file) => file.name)}, pending);
  const waiting = addMessage("assistant", "_Thinking…_", {}, pending);
  const stop = el("button", "text-button");
  stop.type = "button";
  stop.textContent = "■ Stop & edit";
  stop.addEventListener("click", () => {
    logStep("Stopped by user", item.text.slice(0, 120));
    controller.abort();
  });
  waiting.append(stop);
  conversation.append(pending);
  conversation.scrollTop = conversation.scrollHeight;
  running = {item};
  renderQueue();
  const next = [...messages, {role: "user", content: contentFor(item)}];
  logStep("Question sent", item.text.slice(0, 200) || "(files only)");
  const stopWaiting = startActivity("Waiting for " + PROVIDERS[provider.value].name + " to answer…");
  try {
    const relied = activeAssumptions();
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        provider: provider.value,
        model: model.value,
        apiKey: $("api-key").value,
        rules: rules.value,
        messages: next,
        assumptions: relied,
        guidelines: chatGuidelines(),
      }),
      signal: controller.signal,
    });
    const result = await readReply(response);
    pending.remove();
    addMessage("user", item.text, {fileNames: item.files.map((file) => file.name)});
    const turn = recordTurn(item, result.reply, result.audit, relied);
    addMessage("assistant", result.reply, {files: result.files || [], prompts: result.prompts || [], turn});
    messages = [...next, {role: "assistant", content: result.reply}];
    transcript.push({
      question: item.text,
      files: item.files.map((file) => file.name),
      answer: result.reply,
      answerFiles: (result.files || []).filter((file) => !file.error).map((file) => file.name),
      cited: citedIds(result.reply, CITATION),
      assumptions: relied.map(({id, category, statement, value}) => ({id, category, statement, value})),
    });
    logStep("Answer received", "Cited guidelines: " + (citedIds(result.reply, CITATION).join(", ") || "none") + "; assumption questions: " + (result.prompts || []).length);
    running = null;
    stopWaiting();
  } catch (err) {
    stopWaiting();
    pending.remove();
    running = null;
    if (err.name === "AbortError") {
      pauseWith(item, "Stopped. Edit the message, then resume.", "");
    } else {
      logStep("Request failed", err.message);
      pauseWith(item, "Failed. Edit if needed, then resume.", err.message || "Could not reach the local app.");
    }
    return;
  }
  renderQueue();
  pump();
}

$("clear").addEventListener("click", () => {
  if (running) return;
  messages = [];
  transcript = [];
  queue = [];
  attachments = [];
  paused = false;
  conversation.querySelectorAll(".message, .pending-turn").forEach((item) => item.remove());
  $("welcome").hidden = false;
  renderAttachments();
  renderQueue();
  showError("");
});

// Enter sends the message and Shift+Enter adds a new line. Enter is ignored while an input method
// (for example Japanese or Chinese text entry) is still composing a character.
$("prompt").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  form.requestSubmit();
});

document.querySelectorAll(".suggestion").forEach((button) => {
  button.addEventListener("click", () => {
    $("prompt").value = button.childNodes[0].textContent.trim();
    $("prompt").focus();
  });
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("prompt").value.trim();
  if (!text && !attachments.length) return;
  if (attachments.some((file) => file.status === "reading")) return showError("Wait for the attached files to finish reading.");
  if (attachments.some((file) => file.status === "error")) return showError("Remove the failed attachments before sending.");
  const problem = settingsProblem();
  if (problem) return showError(problem);
  showError("");
  const item = {
    id: nextId++,
    text,
    files: attachments.filter((file) => file.status === "ready").map((file) => ({name: file.name, text: file.text})),
    paused: false,
  };
  const size = contentFor(item).length;
  if (size > MAX_MESSAGE_CHARS) return showError("This message and its attachments are " + size.toLocaleString() + " characters. One message can hold 200,000, so remove an attachment or shorten the message.");
  queue.push(item);
  attachments = [];
  $("prompt").value = "";
  renderAttachments();
  renderQueue();
  pump();
});

