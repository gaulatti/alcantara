# Guest calls: what it takes to beat vMix Call and VDO.Ninja

The owner's bar (2026-12-25): guest calls here must be clearly better than vMix Call and VDO.Ninja, not level with
them. This page says where calls already win, where they lose, and the order to close the gaps. What exists today is
in [calls.md](calls.md). The claims about the two products come from general knowledge of them and were not rechecked
against their current releases; the claims about Alcántara were checked against the code on 2026-12-25.

## Where calls already win

| | vMix Call | VDO.Ninja | Alcántara |
| --- | --- | --- | --- |
| Needs a Windows production PC running | Yes | No | No: it runs on the servers, the operator uses a browser |
| Guest goes to air with one action | Add an input, build a layout | Paste a link into a scene per guest | **Put on air**, and the layout rearranges itself for 1 to 6 guests, animated |
| Screening before air | Password only | Director room | Waiting room, admit, cue, and a TAKE that is refused while a guest is not ready |
| Mix-minus and talkback | Automatic mix-minus, talkback by bus | Manual | Automatic mix-minus, hold-to-talk per guest, never on air |
| Chat with guests | Basic | Yes | Kept in the database, general and one-to-one |
| Recording each source | One recorder per input, on the PC | Local or remote, by hand | One file per track on the server, restarted when it fails |
| Works on networks that allow only port 443 | Mostly | Often not (peer to peer) | Yes, TURN over TLS |
| Automation | Scripting, HTTP API | URL parameters, an API | Every action is an API and an MCP tool, with a dry run |
| Goes to YouTube, Twitch and others | From the PC | Through OBS | A switch per program, relayed by the servers |

## Where calls lose today

Ranked by how much a producer notices.

1. **Picture quality is left to defaults.** The guest page sets no resolution, bitrate or codec. VDO.Ninja lets the
   director push a guest to 1080p at a chosen bitrate, and vMix Call offers 1080p. A guest on a good line looks no
   better here than one on a bad line.
2. **No screen share.** Both products have it. It is the first thing a presenter guest asks for.
3. **The operator cannot fix a guest's setup.** VDO.Ninja's director can change a guest's camera, microphone,
   resolution and mute from their side. Here the operator has to talk the guest through it.
4. **No connection figures per guest.** Packet loss, bitrate and frame size are not shown to the operator. A bad line
   is found on air.
5. **Layouts are one family.** Guests share the picture as equal boxes. There is no "host large, guests small", no
   spotlight on whoever speaks, no picture in picture over a scene, no name straps drawn with the box.
6. **Six guests on air.** vMix Call takes eight. Raising the limit is small; the 3×2 layout is the real limit.
7. **Nothing comes in except a browser guest.** No phone dial-in, no SRT or WHIP contribution from an encoder. The
   external source registry exists but its ingest service is not run.
8. **No mixed recording of the call**, only one file per track.
9. **Guest comforts are missing**: a test of camera and microphone before joining, a teleprompter, a countdown to
   air, a QR code to join from a phone.

## Order of work

Each line is one self-contained change that can ship on its own.

**First, the things a viewer sees.**

- Quality profiles per guest: 720p, 1080p and "bad line", set by the operator from the guest's strip, applied on
  the guest's side without a rejoin. Default to the best the line holds.
- Connection figures on every strip (loss, bitrate, frame size, round trip), with a warning before TAKE when a line
  is poor.
- Layout choices for guests together: equal boxes (today), host large with guests in a column, and spotlight that
  follows the speaker. Name straps drawn by the brand package, on or off per scene.
- Eight guests on air (4×2), then the same layouts.

**Second, the things a producer does every show.**

- Screen share as a second source from the same guest, routed like a camera.
- Remote control of a guest's devices: pick their camera and microphone, mute, and restart their capture.
- A check page before joining: camera, microphone and a line test, with plain advice when one fails.
- Countdown and "you are on air" on the guest page, driven by the same TAKE that puts them up.

**Third, reach.**

- Run the ingest service so an encoder (SRT, WHIP, RTMP) is a source like a guest.
- Phone dial-in as an audio-only guest.
- A mixed recording of the call beside the per-track files.
- A vertical render for TikTok and Reels (today those destinations get the 16:9 picture).

## What "way better" means when this is done

A producer with no production PC invites up to eight people by link, sees each line's health before air, fixes a
guest's camera without talking them through it, puts any mix of them on air with one action each in a layout that
moves by itself, and the same picture goes to the channel, YouTube, Twitch and the rest. Neither product does all of
that without a second tool.
