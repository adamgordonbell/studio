# How the editor's page and its server stay in step

The server holds one document per open project, the **head**. The page holds a copy, edits it before the
server has answered, and hears of everybody's changes over `/events`. This is the model of that, as one
small machine: `lib/fst/page-sync.ts` (pure), kept and carried out by `client/page-sync.ts`.

## The head

A head is `{projectId, seq, hash}` (`HeadRef`, `lib/fst/routes.ts`). Two facts carry the rest:

- **The number only grows** within a project: edits, undone saves and loads all take the next one
  (`cli/fst/session.ts`). A page that holds 7 and hears of 9 is behind; one that hears of 5 is not. So the
  page never has to work out whether a change it hears of was its own.
- **A number means nothing without its project.** Each project counts for itself, so every message that
  carries a number carries the project too.

An edit made on the page names the number it was made on (`baseSeq`). The server makes it only if that is
still the head, and answers with the number and hash it got: compare-and-set. The page compares hashes.

It also has a name of its own (`id`), and the server keeps what became of each name
(`cli/fst/command-ledger.ts`, on disk). So a page that got no answer asks again under the same name: an edit
that was made is answered, not made a second time, also by a server started since. It asks three times.

## The states

| State | The page | On the screen |
|---|---|---|
| `opening` | asked the server to open a project | whatever was there |
| `level` | holds the head, as far as it knows | the head |
| `ahead` | made edits the server has not answered, in order | the head with those edits |
| `behind` | knows of a newer head; the document is on its way (`out`, or `old` when more news came since it was asked for), or did not come (`failed`) | the last document it had, or nothing yet |
| `forked` | Descript has commits the server lacks | blocked until loaded again |
| `elsewhere` | the server has another project open | blocked: go there, or bring this one back |

Writes come in two kinds. An **edit** is made here at once and confirmed by hash. An **ask** (a merge, a
spread, an undo without a plan) is worked out by the server; the page sees it when the head has moved.
Asks go out side by side; edits go one at a time, because each names the head the one before it makes.

## What each event does

Blank: nothing. "Drop" tells every unanswered write that it was not made.

| Event | `level` | `ahead` | `behind` | `forked` | `elsewhere` |
|---|---|---|---|---|---|
| an edit here | show, send → `ahead` | show, wait in line | not made, says why | not made | not made |
| an ask | send | wait for the edits | send | not made | not made |
| our edit made, same hash | | confirm; send the next, or the asks → `level`, or `behind` if a higher number was heard | | | |
| our edit made, other hash | | drop, back to the base, fetch → `behind`; that kind of edit goes through the server from now on | | | |
| our edit made, and mended so that it could be saved | | confirm; drop the ones after it, keep it on the screen, fetch → `behind` | | | |
| our edit refused, or no answer | | drop, back to the base, fetch → `behind` | | | |
| an ask answered | as "head at N" | | as "head at N" | | |
| head at N, higher | fetch → `behind` | note N | note N; fetch if the last failed | | our project: fetch → `behind` |
| head at N, not higher | | | | | |
| the server is on another project | → `elsewhere` | drop → `elsewhere` | drop → `elsewhere` | | |
| someone wrote in Descript | → `forked` | drop → `forked` | drop → `forked` | | |
| the document arrives | | | show → `level`; if older than N, show and fetch again | | |
| the document fails | | | `failed`, says so | | |
| a refresh is asked for | fetch → `behind` | after the last answer | fetch | | |
| opening a project | drop → `opening` | ← | ← | ← | ← |

A stream that dropped is not a state. Whatever was missed comes down to one number, which `hello` gives on
reconnecting: it is "head at N" like any other.

Three things are kept beside the machine because they are not about the head: the session's health
(`healthFrozen`, writes off while Descript cannot save), whether the audio that is sounding is an old render
(`audioStale`), and the server process the page first spoke to (`serverSession`; another one means reload).

## With no connection

`descript fst --allow-write --offline-edits`. **Off by default.** Without it an edit that gets no answer is
dropped, as in the table. With it, an edit is kept in the browser until Descript has it, and a line that is
down is a long wait and not another way of working: `lib/fst/outbox.ts` applies, stores, sends and confirms
each edit alike.

An edit is in IndexedDB (`client/kept-edits.ts`) a moment after it is on the screen, and leaves it when the
server says that it is **saved** (`settled`), not merely made. They go out one at a time, in order. Tries are
2, 4, 8, 15 and then 30 s apart, and at once when the stream is back. A failed save, or a server started
again, sends them all again; the names make that safe.

An edit goes out with the hash of the document it was made on:

| The server's document | What it does |
|---|---|
| is that one | makes it as it makes any edit |
| is another | puts it where its recorded audio is now (`lib/fst/commands/place.ts`), or refuses for good, and says why |

| The edit | No connection | …and the project was changed meanwhile |
|---|---|---|
| trim, cut, mute, unmute, a deleted range or clip | waits | goes to its own audio, or is asked about |
| a space, a split, a range over a space, a batch of clips | waits | is asked about |
| undo, redo | waits; an edit that never left is only taken off | goes to the edit it names, by its History row; one planned by the server is asked about |
| ignore, unignore | waits | the same: a finding is named by its place on the recording |
| a merge, a spread, a "remove all", trimming silences, a repair, ↩ on a row | refused at once, with the reason (`NEEDS_SERVER`, `lib/fst/made-here.ts`) | |

"Asked about": the edit is off the timeline and in the window behind the badge, with where it was and why it
has no place. **go there** shows the place, **drop it** forgets the edit and what was made on top of it.
Nothing is guessed. Now and then it asks with nobody else there: an undo of an edit that had been sent is made
by its History row, which can leave the clips in other pieces than the page shows, and a space or a split made
after it then has no document of its own. `unsure` is a server that ended in the middle of a save of a project that has changed
since: the edit may be there already.

The badge is beside the clock: `◌ offline · 3` (orange), `⇡ 3` (blue: the line is there and they are late),
`⚠ 1` (to be decided). Descript not saving, as when its session has run out, is `offline` too: with the
switch, edits are not frozen for it.

**Loaded again with no connection**, the page opens where the browser lets a service worker keep it
(`client/page-worker.ts`): over https or on localhost. Over plain http on any other name it cannot, and the
edits wait in the browser until the page opens. It opens on the copy of the document in `client/doc-cache.ts`
with the waiting edits on it. It has no findings, and only sound that is still loaded. A project with sequence
twins does not open so: only the server says which twin plays.

A server started without the switch leaves waiting edits where they are, and the page says that they are there.

A tab sends its own edits. One that is closed leaves them to the next tab that opens, which first asks the
others whether they are still there.

What the machine above does for them: a kept edit can be made while `behind` with a failed fetch; no answer
leaves it in front of the line; a refusal for good takes it off and lets the ones after it go (law 6 is for
edits that are not kept: these name their audio); and once the server has placed one elsewhere (`apart`), its
document is asked for when the last is answered.

`test/outbox.test.ts` runs all of it over a line that loses, doubles and delays, with saves that fail or land
unheard and both ends started again (`test/outbox-harness.ts`). Alone, the document is the one the same edits
leave online; with others, each edit is in it or asked about.

## The laws

`test/page-sync.test.ts` checks these over generated runs in which requests and answers overtake each other,
events are lost, saves fail and projects are switched.

1. **It ends together.** Once everything on its way has arrived and the stream is up, a page is `level` with
   the server's document, or says that it is `forked` or `elsewhere`.
2. **The label is right.** The document held under number N is the one the server had at N.
3. **The screen is the head the page holds, with its own unanswered edits on top**, and nothing else.
   An edit that the server mended stays on top until the mended document arrives.
4. **Every write is answered once**: made, or not made and why. One that is kept is answered in the end.
5. **Writes reach the server in the order they were made.**
6. **A refused edit takes with it everything after it.** The later ones were made on the sight of it. There is
   no replaying: an edit's times are read off the screen, and mean something else on another document.
7. **"The project moved on the server" is shown if and only if** somebody else's change cost the user an edit.
8. **Findings of head N are current only for head N.** `/lint` says which head its rows are of. Rows an action
   hid stay hidden, and the "re-checking after undo" mark stays up, until rows that know of the edit arrive.
9. **An answer to a question nobody is waiting on changes nothing**: a write given up, a document asked for
   before the last one was.

## Who moved it

The number says *that* the head moved. Who moved it matters in two cases only, so `origin` has three values:

- `descript`: the server's own copy is out of date, and fetching it again would not help → `forked`.
- `me`: this page's own load or reload. It is told to every page and may come with merge warnings, which would
  read as `descript`.
- `server`: everything else, whichever tab or tool it was.

## One edit's turn on the server

The writes of all pages stand in one line (`cli/fst/write-pipeline.ts`). A turn is: apply, tell the pages
(`applied`), answer, relint, write the History row, tell them what ⌘Z reaches (`avail`), leave the line. The
save goes out behind it, and one that fails undoes every edit not yet saved, which is one more move of the head.

On the fixture's whole episode (2026-12-23) a redact takes ~0.9 s to apply and ~0.65 s of relint and record,
a deleted range ~0.3 s and ~0.26 s; the next write waits for all of it. The row cannot go before the relint:
it names the findings that went away, which is what Done lists and what ↩ on a row reverses, and only the
findings of this very head can say. On the page the wait does not show: edits made during it are on screen at
once, and an undo sent before the row is there waits for it in the line.

## A command beside an open page

`edge`, `mute`, `cut`, `spread`, `problems resolve` and `revert --open` post to the server, so the page follows
them like any other write. A command that saves to Descript itself moves the project behind the server, and every
page of it goes to `forked`.

`edit-comp --apply` does either. It asks `/status` first (`cli/editor-or-direct.ts`):

| What answers | It |
|---|---|
| a server with this project open | posts its whole list to `/edit/comp` |
| a server with another project, or nothing on the port | saves to Descript itself |
| nothing, and the last server had this project open | waits 30 s for it to come back, then saves itself |
| a server that is slow, ill, starting again for more than 30 s, trying to load this project, or started without `--allow-write` | stops, with the reason |

A refusal after that stops it too; it never saves behind a server that is there. It asks again just before a save of
its own, since a page can have opened the project meanwhile. The receipt says which way it went (`way`).

The list is one write: planned on the head with the command's own planner, applied, relinted once, saved once, and
recorded as one run with the rows the command would have written. Nothing is mended with it, so that both ways
leave the same document (`test/edit-comp-way-exact.test.ts`); what the save gate refuses is refused here as well.
Twenty cuts on the fixture's whole episode (2026-12-28) take 2.0–2.4 s to apply and ~0.65 s of relint and record.
The server answers nothing else while it applies them.

`tidy --apply` goes the same way, as one `edit-comp` list, and its dry run reads the editor's copy too.
