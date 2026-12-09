# Chyron that follows a live story

A text chyron can follow a live story on a news site. While the story is live, the chyron's headline is the story's
newest update, straight to air: no operator takes it. The story's own CMS publishes the page, and Alcántara only reads
it.

## Operator

In the scene editor, the chyron has **Live story**: paste the story page's link (`https://site/section/the-story`).
Leaving the field stores it normalized (https, lower case, no query, fragment, trailing slash or `.json`). Clear it to
go back to the chyron's own text.

- **Live story with an update:** the headline is the newest update's headline. The CTA stays the operator's.
- **Before the first update, after the story ends, or when the page cannot be read the first time:** the chyron shows
  its own text sequence, as if no story were linked.
- **A read fails after a good one:** the last headline stays on air.

A new update reaches air within about 25 seconds of being published: the site's own render, then at most 10 s in the
backend cache and 15 s until the program page asks again.

## How it works

- The scene stores the link as `liveStoryUrl` in the component's props (scene metadata). Any component's props may
  carry it; the text replaces that component's `textSequence`.
- `GET /program/:programId/live-stories` (public, like the program's state) reads the program's on-air and staged
  scenes, takes every `liveStoryUrl` in them (at most four), and answers `{ feeds: [...] }`, one feed per story:
  `{ url, state: 'live' | 'ended' | null, updates: [{ id, headline, timestamp }], newestSeenAt, fetchedAt }`, newest
  update first, at most five. A caller cannot name a story: only one an operator linked in a scene is ever read.
- The backend reads the JSON published beside the page, `https://host/content/json/articles/<path>.json`, through
  the outbound policy (`docs/outbound-requests.md`). The page JSON is a `live-story` layout whose `body` holds
  `liveUpdate` blocks (`headline`, `timestamp`); `statusVariant: 'offline'` means the story ended. Any other page
  follows nothing.
- Each story is read at most once every 10 s however many program pages ask, and the last 50 stories are remembered.
  A missing page (404) is a story with no updates.
- The program page (`frontend/app/utils/liveStoryChyron.ts`) asks every 15 s while its on-air or staged scene follows
  a story, and nothing otherwise. The confidence monitors render the same page, so preview and program show the same
  headline.

Code: `backend/src/live-stories/`, `frontend/app/utils/liveStoryChyron.ts`, the **Live story** field in
`frontend/app/components/editors/ProgramChyronEditorFields.tsx`.
