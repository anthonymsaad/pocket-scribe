# Pocket Scribe

A prototype that turns spoken dictation into a drafted clinical note, entirely on the device.

- Speech recognition and note writing run in the browser (WebGPU). No audio or text is sent anywhere.
- Notes are encrypted with a passcode (PBKDF2 + AES-GCM) and erase themselves on a timer.
- After the models are downloaded once, a service worker refuses every outside network request.
- A deterministic cross-check compares the drafted note with the dictation: numbers, sides, negatives and omissions.
- There is no account, server, analytics or tracking. This site serves static files only.

## Status

Experimental. The small on-device models mishear medical terms and can drop or add content.
This is a drafting aid, not a medical device, and it carries no warranty. Do not use it with
real patient information unless your institution has approved it, and read every note before
it goes into a chart.

## Run locally

    ./fetch-vendor.sh        # once: pinned libraries, checksum-verified
    python3 serve.py 8798
    node --test test/unit.test.mjs

## Third-party software

`fetch-vendor.sh` downloads into `vendor/transformers/` unmodified, checksum-verified copies of `@huggingface/transformers` (Apache-2.0) and
`onnxruntime-web` (MIT); see `VERSIONS.txt` and the licence files there. Model weights are
downloaded at first run from Hugging Face under their own licences (Whisper: MIT; Gemma: Gemma terms of use).
