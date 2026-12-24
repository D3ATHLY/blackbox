# BlackBox 2.1.7 — PS5 firmware 14.00 elevation fix

## Symptom

On PS5 firmware 14.00, BlackBox 2.1.7 starts but stays on **"Waiting for connection…"** forever.

Its own log (`/mnt/sandbox/PPSA11453_000/download0/hui/dev/app.log`) shows:

```
[PS5-REACT] filesystem access status=9 path=helper
[REACT] [catalog-sync] not read: network.request : native networking requires successful console filesystem elevation
```

(9 = `LAPY_ELEVATION_TRANSPORT_ERROR`.)

## Root cause

BlackBox 2.1.7 ships `/app0/lapy.elf` — the Lapy "owned-root" one-shot elevation
helper (155,072 bytes, manifest `validated_firmware: ["12.02"]`). It was built
with an old PS5 Payload SDK whose kernel init has no 14.00 case, so the helper
dies before it can reply and the runtime never gets its `/data` elevation.
Without elevation the ps5-react runtime refuses to use its native networking.

## What this fix changes

Only two files inside the `PPSA11453.exfat` image are replaced:

| File in image | Old | New |
|---|---|---|
| `/app0/lapy.elf` | 155,072 B, old SDK | 156,016 B, rebuilt with **PS5 Payload SDK v0.50** |
| `/app0/lapy-manifest.json` | old sha256 | regenerated manifest matching the new helper |

The helper is rebuilt from the same upstream owned-root source the original
came from (`BlackBearRevived/ps5-lapy-bootstrap` @ `57fcc19`, identical
`protocol_sha256` `bb02c4aa…`), one-shot helper mode, `TARGET_TITLE=PPSA11453`,
with SDK v0.50 (first SDK line that supports firmware 14.00+).

- new `lapy.elf` sha256: `932476906b0262fef1648f2f9ad445a5d9045ab078dc5526308906933ea85549`
- `lapy-manifest.json`: `mode=elf-helper`, `service=false`, `max_requests=1`,
  `target_title=PPSA11453`, `protocol_sha256=bb02c4aa814eaba7a7a423a31b29ff41f786212c2953678cf29434e85fa0f869`
- `eboot.bin`, `sce_sys`, certs, fonts and all other app files are untouched.
- Image checked with `fsck.exfat` (clean).

## Verified on

Retail PS5 **CFI-1016A, firmware 14.00**, kstuff + AniketosHEN 0.04w +
ShadowMountPlus 1.7beta14a:

```
[PS5-REACT] filesystem access status=0 path=helper
[REACT] [catalog-sync] 2026-12-24T21:56:04.872Z: 2049 games
[REACT] [catalog-sync] catalog arrived: 2034 games
```

## Install

1. Close BlackBox if it is running.
2. Download `PPSA11453.exfat` from the release and copy it to
   `/data/homebrew/PPSA11453.exfat` (overwrite the old image), e.g. over FTP.
3. Wait for ShadowMountPlus to pick up the changed image (or reboot), then
   start BlackBox from the home screen.

### Upgrading from the broken 2.1.7 on 14.00

The old build created `/data/ps5-react` from inside its sandbox (owned by the
sandbox user). After elevation that directory can deny writes
(`fs.writeFile /data/ps5-react/PPSA11453/blackbox/…: Permission denied`,
catalog not kept). Before launching the fixed build, rename it away once
(e.g. FTP: rename `/data/ps5-react` to `/data/ps5-react-old`) so BlackBox
recreates it as its elevated user. A clean install does not need this step.

## Rebuild it yourself

`build-helper.sh` reproduces the helper build (SDK v0.50 + pinned Lapy source,
about 2 minutes on Linux/WSL), `patch-image.sh` swaps the two files inside the
image.

## Notes

- This is an unofficial package-level hotfix, not a change to BlackBox's
  sources (the app runtime is not published in this repository).
- The proper upstream fix is the same: rebuild the bundled Lapy helper with
  Payload SDK ≥ v0.50, or have the runtime request elevation through the HEN
  (`/download0/etahen_jailbreak`).
