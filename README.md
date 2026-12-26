# Eyes Up

**A Deaf student can't watch the teacher sign and write notes at the same time. Eyes Up lets them keep watching.**

**[Try it in your browser](https://vigohan95.github.io/eyes-up/).** No key, no camera, no account. It opens on a 73-second signed lesson with the index `iris.5.glance` returned for it.

![Nine seconds of the page. A click on the striped row, the 5.6 seconds where IRIS returned no captions, replays the original. M marks the moment and the video gets a red ring. S plays that stretch again at half speed.](docs/eyes-up.gif)

In a signed class your eyes are the only way in. Look down to write and you miss what the teacher signs next. Eyes Up puts a timed index next to the lesson video, made by Sign-Speak IRIS 5, so you can keep watching and still find your way back:

- **I didn't get this** marks the moment. No typing. Press **M** and you don't look for the button either; the video gets a red ring so you know it landed.
- **Sign a question** records you asking in sign and ties the clip to that moment. **Save clip** gives you the file, named after the lesson and the time, to send to a teacher or a classmate.
- **Find a word** jumps to every caption in the lesson that has it. A sentence IRIS missed can't be found this way; that is what the marked gaps are for.
- Where IRIS returned nothing, the index shows a marked gap. One click replays the original from just before it. Press **S** and only that stretch plays again at half speed, then stops. Captions here are an index, not the teacher.
- The two keys can be switched off with a checkbox, for anyone whose screen reader or voice control uses single letters.

Notes and signed questions stay in your browser. One button deletes them. A clip you save as a file is an ordinary file on your device, and that button does not touch it.

The bundled water-cycle lesson went through `iris.5.glance` for real, and the index is saved untouched, as it came back: 14 segments for 73.5 seconds of signing, with one whole sentence missing. Open the page and you see that hole as 5.6 seconds with no captions. The signer is a Sign-Speak SLG 3 avatar, not a person.

## For judges: try it in two minutes

No key, no camera and no account needed. The quickest way is the [online copy](https://vigohan95.github.io/eyes-up/), the same page with the three bundled lessons. It has no helper behind it, so it can't make a new index, and it says so.

To run it yourself, with Node 22 or newer:

```
git clone https://github.com/vigohan95/eyes-up
cd eyes-up
node app/proxy.js
```

Open http://127.0.0.1:8787/. The Lesson menu has three bundled lessons, and they are not the same kind of thing:

- **The water cycle (Sign-Speak avatar, real index)** is the one to judge, and the one the page opens on. The index beside it is what `iris.5.glance` returned for that exact video file, saved as it came back, missed sentence included.
- **Weather signs (simulated)** and **Numbers 1-10 (simulated)** are not API output. The video and the text were both made up to show the layout, and the page labels them as simulated.

On the water cycle, press **M** while it plays (or the **I didn't get this** button), type `rain` into **Find a word**, and click the row marked as 5.6 seconds with no captions. Then press **S**: those seconds play again at half speed and stop. **Sign a question** asks for a camera; everything else works without one. Making an index for your own video is the only part that needs a key. Without one, the **Add your own lesson video** panel says so and still lets you open a video and attach a saved index.

## Index your own video

There is nothing to install. Start the helper with a Sign-Speak secret key:

```
# macOS / Linux
SIGNSPEAK_API_KEY=s8k_sk_... node app/proxy.js

# Windows PowerShell
$env:SIGNSPEAK_API_KEY = "s8k_sk_..."; node app/proxy.js

# Windows cmd
set "SIGNSPEAK_API_KEY=s8k_sk_..." && node app/proxy.js
```

Then open **Add your own lesson video**, choose the file, tick that the signer agreed, and press **Make an index with Sign-Speak**. Save the index when it comes back; with the saved file the lesson never has to be sent again.

`IRIS5_PORT` changes the port; use it if 8787 is taken. With a key set, `IRIS5_LOG=requests.log` writes one line for each index request from the page and each call the helper makes to Sign-Speak for it: who asked whom, method, path, status. No headers and no bodies.

When it starts, the helper deletes only uploads it made itself and could not delete last time. It leaves everything else under your key alone. If a reply was lost mid-upload and you want every input file under the key removed, start it once with `IRIS5_SWEEP=all`; that does delete other projects' input files on the same key.

## How it uses Sign-Speak

The page never sees the API key. It talks only to the helper on 127.0.0.1, and the helper talks to Sign-Speak:

1. `GET /v1/sign/translations` to look for a finished job carrying this video's hash in `metadata.lesson_id`. If there is one, it is fetched and nothing is uploaded.
2. Otherwise `POST /v1/files`, wait until the file is ready, `POST /v1/sign/translations` with `iris.5.glance` and the hash in `metadata.lesson_id`, then poll.
3. `DELETE /v1/files/:id` as soon as the segments are back. Sign-Speak's own terms say a copy may be kept for up to 14 days; the page says so before you send anything.

An index made here is tied to its video by a hash of the file (SHA-256 over 8 MB chunks). Attach it to another video and it is refused. An index file from elsewhere, with no such id, is only matched by length, and the page says "not verified".

The demo film uses the same avatar lesson. No real person was filmed.

## What was checked

| What | How to run it | Result |
| --- | --- | --- |
| Logic: gaps, notes, lesson library, helper | `node --test --test-concurrency=1 "app/*.test.js"` | 174 of 174 pass |
| The page, in headless Chrome | `node app/ui-check.mjs out/ui` | 133 checks pass |
| The page through the helper, against a stand-in API | `node app/proxy-ui-check.mjs out/proxy-ui` | 36 checks pass |
| Starting with no key | `node app/proxy.js`, then open the page | page loads, `/api/status` answers `{"has_key":false}`, the lesson plays |
| The real index against the avatar's script | `node scripts/score-sample.cjs` | word error rate 33.6% (128 script words, 133 caption words) |
| One real `iris.5.glance` run on the 73.5-second lesson | needs a key, so not repeatable without one | 14 segments back in 46.9 seconds end to end |

I ran the first five on Windows with Node 24, from a fresh copy with no key set. The unit tests and the scoring script were also run on Linux (Ubuntu under WSL, Node 22). The two browser suites have only been run on Windows. Nothing here was run on macOS.

`score-sample.cjs` lists two script lines with under 30% caption cover. "High in the sky, the air is cold." never came back; that is the 5.6-second gap. "Plants help too" did come back, about 3 seconds late. The 33.6% is why the page shows gaps and does not smooth them over.

The first three need Node 22. The two browser suites drive headless Chrome over its debugging port and also need Chrome. They look for it in the usual place on Windows, macOS and Linux; set `CHROME` to its path if it is somewhere else. Everything runs against `app/fake-signspeak.js`, a stand-in for the API, so the tests spend no credits.

## What is where

- `app/index.html` and the scripts next to it: the page (`index.html` at the top only forwards to it)
- `app/proxy.js`: the local helper
- `app/demo/`: the bundled lessons; `water-cycle.mp4` with its real index, two simulated ones marked as such
- `scripts/record-demo.mjs`: films the demo in headless Chrome (needs Node 22, Chrome and ffmpeg; set `CHROME` to its path off Windows)
- `scripts/make-sample.cjs`, `translate-sample.cjs`, `score-sample.cjs`: how the avatar lesson was generated, indexed and scored. The first two call the real API and spend credits when a key is set.
- `sample/`: the scripts the avatar was given. `water-cycle.json` is the bundled lesson; `plants.json` and `question.json` are the lesson and the signed question in the demo film
