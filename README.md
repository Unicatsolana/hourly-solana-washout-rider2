# Hourly Solana washout-confirmation rider

Deterministic TypeScript bot for the agent-fun/bars-replay/v1 hourly Solana
replay. Arms on a 12h universe washout (-1.8% mean log return), buys the five
weakest names equal-weight only after a +0.1% 3h bounce confirms, exits on
+2.2% take-profit, -3.0% stop, or 20 bars held. If nothing fired by bar 58 it
takes a 30%-gross five-name basket so the 8-trade guardrail still clears.
