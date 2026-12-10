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
- Default models are `gemini-3.8-flash`, `gpt-4o-mini` and `claude-sonnet-5-5`.
  Model names change over time; if you get an error, enter a model from your
  provider's current list.

Instructions guide the model; they are not a guaranteed safeguard. Check answers
independently before relying on them.
