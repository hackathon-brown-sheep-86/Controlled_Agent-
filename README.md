# Rulebook: Gemini, OpenAI or Claude

A chat agent that follows your Markdown rules. You use your own API key; there is
no sign-in and nothing to install beyond Python 3.9 or newer (it uses only the
Python standard library).

## Run it on your computer

```powershell
cd agent_keys
python app.py
```

Open http://127.0.0.1:8000, choose a provider, paste your API key, edit or upload
your rules (`.md`), and chat.

## Run it on Databricks Apps

Upload the contents of this folder as a Databricks App, with `app.yaml` at the
top level. Share the app with the people who should use it (`CAN USE`). If the
workspace restricts outbound traffic, allow `generativelanguage.googleapis.com`
(Gemini), `api.openai.com` (OpenAI) and `api.anthropic.com` (Claude) as needed.

## Keys and privacy

- Each person enters their own key. It is kept in the page's memory, sent to this
  app with each message and forwarded to the provider. It is never saved; refreshing
  the page clears it.
- Your rules and conversation are sent to the provider you choose. Free Gemini keys
  have usage limits, and Google may use free-tier content to improve its products.
  Don't send confidential data unless your policy allows it.
- Default models are `gemini-3.6-flash`, `gpt-4o-mini` and `claude-sonnet-5-5`.
  Model names change over time; if you get an error, enter a model from your
  provider's current list.

Instructions guide the model; they are not a guaranteed safeguard. Check answers
independently before relying on them.

In the chat box, press Enter to send a message and Shift+Enter to start a new line.

To continue a chat in a new one, press **Download chat** (it saves `rulebook-chat.md`). In the new chat,
press **📎 Attach files** and choose that file. The file holds the questions, answers, assumptions, and
guideline names, but not your API key, your rulebook, or the text of guidelines and attachments, so keep
your rulebook and guidelines loaded. A message with its attachments can hold 200,000 characters; the app
says so before sending if it is longer.

Excel files (`.xlsx`) are read from the cells that contain data. Formatting far from the data
(for example a whole column formatted down to the last row) does not slow the upload. The text
read from each file is kept up to 2,000,000 characters, which is about 500 pages of text.

## Governance

- A status line above the chat shows whether the platform is ready to chat, which key or setting is missing, and what is running (reading a guideline, drafting suggestions, or waiting for the model).
- When an answer depends on an assumption, the assistant asks for it inside the chat.
  Pick one of the suggested options or type your own value. Each choice is recorded as `A1`, `A2`, and so on.
- Uploading a `.md` file loads a tidied copy into the rules box: line endings and spacing are
  normalised, repeated blank lines and duplicate headings are removed, and a title is added if
  missing. The wording is unchanged. Use the download button to save the result. Nothing is sent to the model.
- Add guideline documents in any format (`.txt`, `.md`, `.pdf`, `.docx`, `.csv`, `.xlsx`, or other
  text files) in section 02.
  Answers cite the ones they used as `G1`, `G2`, and so on. Guidelines are not cited otherwise.
- After a guideline is added, a **Choose the part to use** window opens. Leave both heading boxes empty to use
  the whole guideline, type a start heading and optionally a stop heading (capitals don't matter), or select
  text in the preview to use only that. A part can be up to 40,000 characters; the window says so if it is longer.
  Each guideline row also has **Make rules from a part…** for another part later.
- The **Suggested rules** popup then asks the model to draft rules from that part (needs your API key, so
  uploading is blocked until it is entered). Edit, delete, or add lines (one per line), then **Append to rules**.
  The rules are added under a heading that names the guideline and the part. If a request fails, **Try again**
  continues from the part that failed and keeps your edits.
- **Find sections** (below the guideline list) searches every guideline for a topic you type, such as
  *reserving for term assurance*. Sections are found from headings (numbered headings, `#` headings,
  `Section` or `Chapter` lines, and capitalised headings). A document with fewer than two headings is split
  into blocks of about 4,000 characters. Matching sections are listed with the words they matched. Tick the
  ones to use, or select all. Rules are drafted from them in batches of up to 40,000 characters, at most 10
  requests. Each suggested rule ends with the section it came from, and the rules are added under
  `## Rules: <topic>`. Matching is by words, so a section that uses different wording may need ticking by hand.
- The chat reads at most 300,000 characters of guidelines in total. A longer document is cut to fit, and
  the chat is told so. Topic rules still read the whole document.
  If the connection to the app drops or the model fails, press **Try again**.
  The chosen rules are added under `## Rules from <guideline name>`. **Cancel** changes nothing.
- Each answer has a **View audit trail** link. It expands in place to show the steps taken, the
  assumptions and guidelines relied on, and examples or notes. A **Download Word** button at the top saves that answer's trail.
- The header buttons export the **audit trail** (all questions) and the **work trail** (numbered steps grouped by stage) as Word files.
- Examples and notes come from the model's own knowledge and are marked "source not verified".
  The app has no web search, so check them against the source before relying on them.
- Word files never contain your API key.
- Excel output is formula-driven: inputs are values, and totals and calculations are live formulas
  (Excel calculates them on open). Sheets have a styled title, a teal header, bordered cells, and
  optional column, bar, line, or pie charts with titles and axis labels. Charts were checked
  structurally, not visually, so review them in Excel.
