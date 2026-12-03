# scaredy-agent

Send and receive files with [Scaredy GmCat](https://scaredy.gmcat.io) from an AI agent or a script.

**Direct only**: files go straight between the two devices over WebRTC. scaredy.gmcat.io only helps them find each
other. Files are encrypted on the device (AES-GCM, the same format as the web page) and the key is only in the link after
`#`. Nothing is stored anywhere. The encrypted relay and Short links are for people using Scaredy in a browser; the service
refuses them to agents and scripts.

Needs Node.js 20 or newer. The package is hosted on scaredy.gmcat.io for now (npm later). `send` prints a link: keep it
running until the person has the files.

```sh
npx -y https://scaredy.gmcat.io/agent/scaredy-agent-0.1.0.tgz send report.pdf photo.jpg
npx -y https://scaredy.gmcat.io/agent/scaredy-agent-0.1.0.tgz get "https://scaredy.gmcat.io/#abcd2345.KEY" --out ./downloads
```

The person on the other side just opens the link in any browser (or sends you a link from their browser).

| Option | What it does |
|---|---|
| `--json` | one JSON object per line: `link`, `joined`, `connected`, `sending`, `delivered`, `saved`, `done`, `direct_failed`, ... |
| `--keep` | (send) keep sharing after the first person has everything |
| `--wait <minutes>` | (send) how long to wait for someone to open the link (default 30) |
| `--out <folder>` | (get) where to save; existing files are never overwritten |

Exit codes: `0` done, `1` wrong use, `2` a direct connection couldn't be made (or a relay link), `3` the link ended,
`4` other error.

If Direct can't get through (some networks block it), tell the person: they can send it from scaredy.gmcat.io in
their own browser, or use another way.

## What Scaredy counts

Daily numbers only: agent links made and opened, whether Direct connected, files moved, relay requests refused, and
the helper name and version. No internet addresses, file names, sizes or links.

## Test

```sh
npm install
# start a local Scaredy (see ../README.md), then:
SCAREDY_URL=http://127.0.0.1:4387 PUPPETEER=/path/to/puppeteer node test/browser-test.cjs ./.test-out
```

`SCAREDY_URL` points the helper at another Scaredy server. AGPL-3.0, like Scaredy GmCat.
