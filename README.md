# Family Feud — phone join page and relay

Two small pieces that let party guests join the family Family Feud game from their phones, Jackbox-style.

- `docs/` — the phone page (served by GitHub Pages). Guests scan a QR code on the TV, type their name and pick a team.
- `relay/` — a Cloudflare Worker with a Durable Object per room code. It passes joins and taps (buzz, play/pass, Fast Money typing) between phones and the game on the laptop.

No questions or answers are stored here or ever pass through the relay — they stay in the game file on the host's laptop.
