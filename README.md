# t3-threads-widget

An iOS Home Screen widget that lists your [T3 Code](https://github.com/pingdotgg/t3code) threads, written for [Scriptable](https://scriptable.app). It needs no Mac and no Apple developer account.

Threads that wait for you come first, then failed, running and finished ones. Tapping a thread opens it in the T3 Code app. The copy on screen is in Spanish.

| Size | Threads | Tap |
| --- | --- | --- |
| Small | 3 | Opens the first thread |
| Medium | 4 | Opens the thread you tap |
| Large | 8 | Opens the thread you tap |

## Install

Requires Scriptable 1.8.4 or newer and the T3 Code app.

1. Paste `T3Threads.js` into a new Scriptable script and run it.
2. Choose **Conectar otra máquina** and enter your machine's HTTPS address (T3 Connect or Tailscale) and a pairing code from T3 Code: **Settings → Sharing & access → Authorized clients → Create link**.
3. Add a Scriptable widget to the Home Screen and select the script.

To skip typing addresses, fill in `PRESET_MACHINES`:

```js
const PRESET_MACHINES = [
  { name: "Laptop", url: "https://my-machine.example.ts.net", environmentId: "..." },
];
```

`environmentId` comes from `https://<machine>/.well-known/t3/environment`. The install page in `site/` fills this in from its URL fragment: `#Laptop=<host>~<environmentId>`. A fragment stays in the browser and is not sent to the web host.

## How it works

- The pairing code is exchanged at `/oauth/token` for a bearer session limited to `orchestration:read`, even when the code grants more. The token is stored in Scriptable's Keychain.
- Each refresh reads `GET /api/orchestration/shell` from every connected machine.
- The last result per machine is cached, so a machine that is off keeps its threads on screen, dimmed.

## Limits

- iOS decides when a widget refreshes. The script asks for at least 5 minutes between refreshes. The arrow in the header refreshes on demand.
- A session lasts 30 days, then the machine must be paired again.
- `orchestration:read` also allows reading conversations. Revoke a lost phone in **Authorized clients**.
- `/api/orchestration/shell` is internal to T3 Code and can change with an update.
