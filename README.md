# Neptune Pay STK Push Bot

A Node.js + Express web app for queueing and sending M-Pesa STK Push requests via Neptune Pay with:
- A simple web interface to paste/type mobile numbers
- Strict **1 request every 5 seconds** rate limiting
- Structured JSON progress and error logging for **Render Logs**

## Environment Variables
Set these in Render (or a local `.env` file):
- `NEPTUNE_BASE_URL` (default: `https://api.neptunepay.co.ke`)
- `NEPTUNE_PUBLIC_KEY` (required)
- `NEPTUNE_SECRET_KEY` (required)
- `RATE_LIMIT_MS` (default: `5000`)
- `BOT_ACCESS_TOKEN` (optional — protects the web UI/API if set)
