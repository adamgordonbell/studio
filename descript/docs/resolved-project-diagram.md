# Descript Resolved Project — Type Relationships

> Model reference: these diagrams instantiate [the four layers](document-format.md) (raw file → track → sequence → composition). Read that canonical section first.

## Concrete example: the `test/fixtures/120` project

Two speakers (the guest and the host of a published podcast episode; the tracks carry their first names), each with a 5-minute WAV file.

### Single track — what one speaker looks like

Everything shares one key: the **MediaRef ID**. The MediaRef holds the audio file reference and alignment data. The SequenceScene, Transcript, and their taus all point back to it.

```mermaid
graph TB
    subgraph "Kate's track"
        MR["MediaRef 89c591ba<br/><b>kate-5min.wav</b><br/>duration=300s"]

        MR --> Audio["audio<br/>defaultVoiceId → Voice 'Kate'"]
        MR --> VO["voiceover.metadata"]
        VO --> AL["alignment: 544 words<br/><i>bare tokens for time-mapping</i><br/>Oh @ 7.3s, oh @ 8.1s, It's @ 8.6s..."]

        Scene["SequenceScene 47cf43d7<br/><b>name='Kate'</b> type=sequence"]
        Scene --> STau["Tau<br/>audioSegment.mediaRefId → 89c591ba<br/>duration=300s"]
        STau --> SText["text.string =<br/>'Oh, oh. It's probably a story<br/>that doesn't make any sense...'<br/><i>formatted text with spaces</i>"]

        Trans["Transcript e1e9f3f5<br/><b>name='kate-5min'</b>"]
        Trans --> TRef["transcriptVoiceoverRefId → 89c591ba"]
        Trans --> TTau["Tau<br/>audioSegment.mediaRefId → 89c591ba"]
        TTau --> TText["text.string =<br/>'Oh, oh. It's probably a story...'<br/><i>same formatted text</i>"]
    end

    style MR fill:#e8f5e9
    style Scene fill:#e3f2fd
    style Trans fill:#fff3e0
```

The tau text and the alignment words are **different representations of the same audio**:
- **tau.text.string** = formatted English ("Oh, oh. It's probably...") — for display and editing
- **alignment[]** = bare tokens with timestamps (Oh@7.3s, oh@8.1s) — for time-mapping words to audio

### How one track becomes a composition (single speaker)

```mermaid
graph LR
    subgraph "Source"
        MR["MediaRef<br/>kate-5min.wav"]
        Trans["Transcript<br/>tau text = 'Oh, oh. It's...'"]
        Trans -->|"transcriptVoiceoverRefId"| MR
    end

    subgraph "createCompositionFromSequence"
        Read["reads transcript.tau.text"]
        Trans --> Read
        Read --> Build["makeTau(text, mediaRefId, duration)"]
    end

    subgraph "Result"
        Comp["Composition<br/>tau text = 'Oh, oh. It's...'<br/>tau.audioSegment.mediaRefId → kate-5min"]
    end

    Build --> Comp
```

The composition is a **copy of the transcript text** bound to the same media ref. That's all `createCompositionFromSequence` does.

Note: here the composition tau points straight at the **source** ref `kate-5min` rather than a combined-sequence ref. That is the **duplicate-audio exception** to the composition-ref rule — the only case where comp taus legitimately cite a per-track/source ref (see [the four layers](document-format.md) → *Composition-ref rule and its one exception*). The normal multi-speaker path below points comp taus at the combined sequence ref.

### Two tracks → sequence → composition (multi-speaker)

This is the full 120-sequence structure. Two source tracks get merged into a combined ref, which the composition points to.

```mermaid
graph TB
    subgraph "Source tracks"
        MR_K["MediaRef 89c591ba<br/><b>kate-5min.wav</b><br/>544 alignment words<br/>voice=Kate"]
        MR_A["MediaRef bf01feae<br/><b>adam-5min.wav</b><br/>319 alignment words<br/>voice=Adam"]
    end

    subgraph "Sequence scenes (one per track)"
        SS_K["SequenceScene<br/><b>Kate</b><br/>tau → 89c591ba<br/>text='Oh, oh. It's probably...'"]
        SS_A["SequenceScene<br/><b>Adam</b><br/>tau → bf01feae<br/>text='Yeah. Yeah. How did...'"]
    end

    subgraph "Per-track transcripts"
        T_K["Transcript<br/><b>kate-5min</b><br/>→ 89c591ba"]
        T_A["Transcript<br/><b>adam-5min</b><br/>→ bf01feae"]
    end

    subgraph "Combined (the sequence)"
        MR_C["MediaRef fc36137f<br/><b>Kate and Adam</b><br/>trackSceneIds=[Kate, Adam]<br/>849 alignment words<br/><i>merged + sorted by time</i>"]
        T_C["Transcript<br/><b>Kate and Adam</b><br/>→ fc36137f<br/>text='Yeah. Yeah. How did...<br/>Oh, oh. It's probably...'<br/><i>interleaved by timestamp</i>"]
    end

    subgraph "Composition"
        Comp["Composition<br/><b>Kate and Adam</b><br/>tau → fc36137f<br/>text='Yeah. Yeah. How did...<br/>Oh, oh. It's probably...'<br/><i>same text as combined transcript</i>"]
    end

    MR_K --> SS_K
    MR_A --> SS_A
    MR_K --> T_K
    MR_A --> T_A

    SS_K -.->|"trackSceneId"| MR_C
    SS_A -.->|"trackSceneId"| MR_C
    MR_K -.->|"alignment merged"| MR_C
    MR_A -.->|"alignment merged"| MR_C

    T_C -->|"transcriptVoiceoverRefId"| MR_C
    Comp -->|"tau.audioSegment.mediaRefId"| MR_C

    T_C -->|"createCompositionFromSequence<br/>reads tau text"| Comp

    style MR_K fill:#e8f5e9
    style MR_A fill:#e8f5e9
    style MR_C fill:#c8e6c9
    style SS_K fill:#e3f2fd
    style SS_A fill:#e3f2fd
    style T_K fill:#fff3e0
    style T_A fill:#fff3e0
    style T_C fill:#ffe0b2
    style Comp fill:#f3e5f5
```

### One raw source shared by two sequences (the sharing fact)

Layer 1 (the raw file + its alignment) is **shared**; layer 2 (the track / `SequenceScene`) is **copied per sequence**. Building a second sequence over the same recording makes a *new* `SequenceScene` whose tau still points at the *same* source `MediaRef` — so a `setTrackWords` edit to that source's alignment propagates to every sequence built on it. See [the four layers](document-format.md) → *Sharing*.

```mermaid
graph TB
    MR["MediaRef 89c591ba<br/><b>kate-5min.wav</b><br/>voiceover.metadata.alignment<br/><i>layer 1 — shared, the edit target</i>"]

    subgraph "Sequence A"
        SS_A["SequenceScene 47cf43d7<br/>type=sequence<br/><i>layer 2 — copy A</i>"]
    end
    subgraph "Sequence B (2nd sequence over same recording)"
        SS_B["SequenceScene 9d0e11ff<br/>type=sequence (new id)<br/><i>layer 2 — copy B</i>"]
    end

    SS_A -->|"tau.audioSegment.mediaRefId"| MR
    SS_B -->|"tau.audioSegment.mediaRefId"| MR

    style MR fill:#e8f5e9
    style SS_A fill:#e3f2fd
    style SS_B fill:#e3f2fd
```

### What resolveProject() produces from this

```mermaid
graph TB
    subgraph "ResolvedProject"
        subgraph "sequences[0]: ResolvedSequence"
            RS_MR["mediaRef = combined 'Kate and Adam'<br/>849 alignment words"]
            RS_TR["transcript = combined transcript<br/>text='Yeah. Yeah. How did...'"]
            RS_AL["alignment = merged 849 words<br/>sorted by startTime across speakers"]

            subgraph "tracks[0]: ResolvedTrack"
                RT0_SC["scene = SequenceScene 'Kate'"]
                RT0_TR["transcript = 'kate-5min'"]
                RT0_MR["mediaRef = kate-5min.wav"]
                RT0_AL["alignment = 544 words"]
            end

            subgraph "tracks[1]: ResolvedTrack"
                RT1_SC["scene = SequenceScene 'Adam'"]
                RT1_TR["transcript = 'adam-5min'"]
                RT1_MR["mediaRef = adam-5min.wav"]
                RT1_AL["alignment = 319 words"]
            end
        end

        VM["voiceMap<br/>da5c662b → 'Kate'<br/>5e28a665 → 'Adam'"]
    end

    style RS_MR fill:#c8e6c9
    style RS_TR fill:#ffe0b2
    style RT0_MR fill:#e8f5e9
    style RT1_MR fill:#e8f5e9
```

### The two kinds of text (the current bug)

```mermaid
graph TB
    subgraph "Pipeline API response"
        FT["formatted_text =<br/>'Oh, oh. It's probably a story...'<br/><i>proper English with spaces</i>"]
        AW["alignment[] =<br/>Oh|7.3|7.5, oh|8.1|8.1, It's|8.6|8.8<br/><i>bare tokens, no spaces</i>"]
    end

    subgraph "What should happen"
        FT -->|"goes into"| TAU_OK["tau.text.string<br/>'Oh, oh. It's probably...'"]
        AW -->|"goes into"| META_OK["mediaRef.voiceover.metadata.alignment"]
    end

    subgraph "What create-project.ts does now ❌"
        AW -->|"words.join('')"| TAU_BAD["tau.text.string<br/>'OhohIt'sprobablyastory...'"]
    end

    style TAU_OK fill:#c8e6c9
    style TAU_BAD fill:#ffcdd2
    style FT fill:#e3f2fd
    style AW fill:#fff3e0
```

## Scene types share a base

Composition, Transcript, and SequenceScene all extend SceneBase. The key thing: they **all have a Timeline**, and the Timeline has taus. Every tau can have an audioSegment that points to a MediaRef.

```mermaid
classDiagram
    class SceneBase {
        id: string
        name: string
        timeline: Timeline
    }

    class Composition {
        type: "composition"
    }

    class Transcript {
        type: "transcript"
        transcriptVoiceoverRefId: string
    }

    class SequenceScene {
        type: "sequence"
        includeTranscript: boolean
    }

    class Timeline {
        superTau: SuperTau
        cards: TrackComponent
    }

    class SuperTau {
        taus: Tau[]
    }

    class Tau {
        id: string
        text: string
        audioSegment: AudioSegment
    }

    class AudioSegment {
        mediaRefId: string
        offset: number
        duration: number
    }

    SceneBase <|-- Composition
    SceneBase <|-- Transcript
    SceneBase <|-- SequenceScene
    SceneBase --> "1" Timeline
    Timeline --> "1" SuperTau
    SuperTau --> "*" Tau
    Tau --> "0..1" AudioSegment
    AudioSegment --> MediaRef : mediaRefId
    Transcript --> MediaRef : transcriptVoiceoverRefId

    note for Tau "text = formatted display text\naudioSegment = which audio, where"
    note for Transcript "transcriptVoiceoverRefId points\nto the SAME MediaRef as its tau"
```

## Voice ↔ Alignment linkage

```mermaid
flowchart LR
    V["Voice<br/>id=da5c662b<br/>name='Kate'"] -->|"voice.id"| DVid["MediaRef kate-5min.wav<br/>.audio.defaultVoiceId"]
    V -->|"voice.id"| Spk["AlignmentWord<br/>.speaker.speakerId<br/>(in combined ref)"]
```
