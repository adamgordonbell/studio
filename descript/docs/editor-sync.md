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

## The laws

`test/page-sync.test.ts` checks these over generated runs in which requests and answers overtake each other,
events are lost, saves fail and projects are switched.

1. **It ends together.** Once everything on its way has arrived and the stream is up, a page is `level` with
   the server's document, or says that it is `forked` or `elsewhere`.
2. **The label is right.** The document held under number N is the one the server had at N.
3. **The screen is the head the page holds, with its own unanswered edits on top**, and nothing else.
   An edit that the server mended stays on top until the mended document arrives.
4. **Every write is answered once**: made, or not made and why.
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
