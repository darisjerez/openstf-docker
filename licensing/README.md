# Offline licensing (vendor only)

Client images contain no readable source: each Node service is bundled,
obfuscated and AES-256-GCM encrypted at build time (`common/protect/`). The
in-image loader only decrypts it when a license file signed by you is present,
matches the machine it runs on, and hasn't expired. No network calls.

This folder never ships: it's excluded from the Docker build context, and
`keys/` and `licenses/` are gitignored.

## One-time setup

```bash
node licensing/keygen.js                          # creates keys/ + common/license-public-key.txt
gh secret set CODE_KEY < licensing/keys/code-key.txt
git add common/license-public-key.txt && git commit -m "Add license public key"
```

**Back up `licensing/keys/` offline.** It holds:

| File | Purpose | If lost | If leaked |
|------|---------|---------|-----------|
| `signing-private.pem` | Signs licenses | Can't issue or renew licenses → new keys, rebuild images, re-license every client | Anyone can mint licenses |
| `code-key.txt` | Encrypts service code (also the `CODE_KEY` CI secret) | Can't issue licenses for existing images | Published images can be decrypted |

Rotating either key (`keygen.js --force`) means publishing new images and
issuing every client a new license.

## Licensing a client

1. Client pulls the images and sends you their machine code:
   ```bash
   docker compose -f docker-compose.v3.yml run --rm --no-deps spotify-healer node loader.js --machine-code
   ```
   The Windows installer shows it (and copies it to the clipboard) instead.
   Services without a valid license also print the code in their logs.
2. Issue the license (default 365 days):
   ```bash
   node licensing/issue-license.js --client "Acme Corp" --machine 11FC-AC90-E75A-D452-65F9-2044-BC8C-30C6
   ```
3. Send them the file from `licensing/licenses/`; it goes in
   `./license/license.json` next to their compose file. Every issued license
   is recorded in `licensing/licenses/issued.log`.

Renewal = issue a new file for the same machine code. There is no remote
revoke: a license runs until its expiry date.

## What the machine code is

| Platform | Bound to | Changes when |
|----------|----------|--------------|
| Linux (`docker-compose.client.yml`) | Hardware UUID + `/etc/machine-id` | OS reinstall, motherboard swap |
| Mac/Windows (`docker-compose.client.bridge.yml`) | Docker Desktop engine ID | Docker Desktop reset/purge/reinstall |

## Limits

This stops copying an installation to another machine, editing or forging
license files, running past expiry, and casual clock rollback. It cannot stop
someone with admin rights on a licensed machine from extracting the decrypted
code from memory, or from faking the machine identity files once they know
which ones are used. Pair it with a written license agreement.
