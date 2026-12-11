# Overdub / AI-speaker ("imputation") API — findings from the deobfuscated client

Source: a deobfuscated copy of the app's frontend bundle, kept locally under `reference/deobfuscated/` (chunk-app, chunk-5007; gitignored, not in the repo), read 2026-11-04. Line numbers are in those files. Confirmed-by-capture items are marked ✔ in the capture section at the bottom; everything else is from code only.

## 1. Request flow (REST, same stytch JWT as the rest of `lib/transport`)

Task config `jv` at `chunk-app/deobfuscated.js:105014` (`rg -n 'endpoint: "overdub",'`); POST/GET helper in `chunk-5007/61276.js`.

- **Create:** `POST /projects/{projectId}/overdub` → `{id, state, result?}`.
- **Poll:** `GET /projects/{projectId}/overdub/{taskId}` until `state === "done" || state === "error"` (`chunk-app:106353`). 429 → treated as `hold` (wait 1–5 min). 502 on poll → still running. 404 on create → voice not available to this account.
- Backoff `_x` (`:106305`): 5 s for the first 25 polls, then 30 s, give up after 50. Client throttles to 5 concurrent / 9 per 10 s.
- No websocket, no receipt, no pre-authorization. Billing is a client-side paywall check only (`aiSpeechTextToSpeech`).
- **Body** (`payloadJsonFromPayload`, snake_case): `text`, `voice_id`, `tau_id`, `composition_id`, `prefix_text`, `suffix_text`, `original_text`, `prefix_audio_url`, `suffix_audio_url`, `original_audio_url`, `allow_prefix_expansion`, `allow_suffix_expansion`, `min_duration_ms`, `max_duration_ms`, `language_code`, `generation_trigger`, optional `tts_model`, `transaction_id`. Builder at `:106893` leaves `composition_id` and `language_code` unset. `voice_id` = speaker's `backendVoiceId`; `max_duration_ms` = `tau.targetDuration*1000`; `generation_trigger` = `tau.creationContext`. Plain TTS (our case): prefix/suffix/original all undefined.
- **Context audio (mid-sentence overdub only):** `Lx` (`:106434`) renders neighbour audio to wav, uploads via `GET /projects/{id}/upload_file?content_type=audio/wav&filename=imputation_prefix-<id>&extension=wav` → PUT bytes to `signed_url` → send `aws_url`. Dropped if context < 0.5 s.
- **Result** (`resultFromResultJson`): `imputation_audio_url`, `offset_prefix`, `offset_suffix`, `alignment`, `gibberish_count`, `multilingual_alignment`, `error_type` (`alignment` | `consent_mismatch`), `output_only_has_generation`, `imputation_audio_asset_id`, `imputation_audio_artifact_id`.
- **Regeneration:** `POST /projects/{id}/overdub/regeneration` with `{tau_id, original:{text,audio_url}, prefix:{…}, suffix:{…}, composition_id, allow_*_expansion}` → `{id}`; same GET to poll. Call `Cx` (`:106328`) adds headers `Te.Xb` (not read).

## 2. Result → mediaRef → tau (`Ox`, `chunk-app:106978`, `rg -n 'assetType: "imputation"'`)

1. Server has already created the asset. `Au.Bg` (`chunk-app/63694.js:21`) gets `{assetType:"imputation", source:"overdub", assetGuid: imputation_audio_asset_id, artifactGuid: imputation_audio_artifact_id, legacyFileUrl: imputation_audio_url, displayName: "overdub-<key>.wav"}`, downloads the artifact for metadata, builds the ref with `Ip` (`chunk-5007/55743.js:72`): `id, assetKey, displayName, isBounced:false, audio, video, voiceover, source, assetJson, isGlobalAsset, assetGuid, assetLocalId`; added via `UPSERT_MEDIA_REFERENCES`.
2. `ADD_AI_SPEECH_RESULT` (`chunk-5007/88917.js:21`) with `{mediaRefId, taskId, isRegeneration, timing:{leftBleed,leftMargin,leftRequest,leftTauBoundary,rightTauBoundary,rightRequest,rightMargin,rightBleed}}`. No prefix/suffix → `leftMargin=0`, `rightMargin=duration`.
3. Reducer `r7` (`chunk-5007/69950.js:58–203`): `tau.audioSegment = {mediaRefId, offset:leftMargin, duration:rightMargin-leftMargin}`; `tau.overdubInfo = {taskKey, taskId, taskData, state:"done", startedByInstallId, gibberishCount, isRegeneration, requestedText, errorType}` (`fe`, `chunk-5007/89428.js:33`); fades `fadeIn=-min(0.025,offset)`, `fadeOut=-min(0.025,tail)`; alignment from `multilingual_alignment` (`zS`) or re-align (`Ah`), else `[]`; pads with a gap tau if shorter than `targetDuration`.

A backup of a project with app-made overdubs shows the resulting shapes: mediaRef `source:"overdub"`, `assetJson.asset_type:"imputation"`, url `imputation-artifact-<guid>.wav`; comp tau carries `overdubInfo{taskKey,state:"done",gibberishCount,isRegeneration,requestedText,taskData{prefixDuration,suffixDuration,…},useLipSync,taskId}` + `replacedContentSceneId` + normal `audioSegment`.

## 3. Voices

`GET /users/me/voices` (`chunk-5007/deobfuscated.js:3929`, `fetchVoices`) → `[{id, owner_id, name, is_public, created_at, access, consent_status, tags, provider, suggested_language}]`. Stock = `is_public` (`ZG`, `chunk-5007/94298.js:312`); clones = `!is_public` (`KX`, `chunk-5007/16737.js:37`). Others: `GET/PUT/DELETE /voices/{id}`, `POST /voices`, `/voices/{id}/consent`, `/voices/{id}/upload_file`, `/voices/{id}/user_permissions`.
To use a voice the document `voices[]` speaker needs `backendVoiceId: <voice.id>` and `consentStatus: "verified"` (`Pi`, `chunk-5007/93688.js:4886`).

## 4. Reusable code

`api()` + `ensureFreshJwt` (`lib/transport/transport.ts`) for create/poll; `editProjectInPlace` two-phase commit for the document edits; `downloadMediaArtifact` (`lib/transport/assets.ts`) for the wav; `buildAudioMediaRef` (`lib/media-ref.ts`) plus `source:"overdub"` and imputation `assetJson`.

## 5. To confirm by capture

Minimal accepted body (text + voice_id + tau_id only? composition_id? must tau_id exist in the committed doc?); in-progress `state` values; full GET response shape (`result` nesting, `alignment`); wire `assetJson` for an imputation ref; server-side quota error; `Te.Xb` headers; whether `tts_model` is needed.

## Confirmed live (on a clone, 2026-11-04) ✔

The Chrome extension's network log does NOT see the app's api.descript.com calls (they run off the
page thread), so the confirmation came from (a) a UI-made "Convert to audio" clip read back out of
the clone's backup and (b) direct calls with our `api()` helper (a scratch probe, not in the repo).

- **Minimal body accepted:** `{text, voice_id, tau_id}` — `POST /projects/{id}/overdub` →
  `{"id": "<task>", "state": "queued"}`. `generation_trigger` is an enum: `"cli-probe"` → 400
  "Invalid request payload input"; omit it (the app sends `"user"`/`"agent"`/`"ai-actions"`).
  `tau_id` need not exist in the committed document (a fresh uuid worked). No `composition_id`
  needed. Each line generates in ~5 s.
- **States seen:** `queued` → `done`. The GET returns `{id, state, result}` with `result`:
  `multilingual_alignment: [{word, start_time, end_time, out_of_vocabulary}]`,
  `imputation_audio_asset_id`, `imputation_audio_artifact_id`, `offset_prefix: 0`,
  `offset_suffix: 0`, `provider: "eleven_labs"`, `model` (`eleven_multilingual_v2` without
  `tts_model`; the app's clip said `eleven_v4`), `output_only_has_generation: false`. No `alignment`
  key in the plain-TTS case.
- **Asset:** `GET /projects/{id}/media_assets/{asset}` → `{asset:{id, lookup_key:
  ".../imputation-asset-<guid>.wav", metadata:{default_display_name:"regenerate", type:"imputation"}}}`;
  `…/artifacts?include_artifact_read_urls=true` → `{data:[{id, size, md5, file_extension:"wav",
  status:"completed", read_url, metadata:{filename:"regenerate", type:"original"}}]}`. 44.1 kHz mono
  pcm_s16le. `downloadMediaArtifact(.., {quality:"original"})` fetches it.
- **Document, as the app writes it** (clone backup after the UI clip): mediaRef `displayName
  "regenerate-<refId>.wav"`, `source:"overdub"`, `assetJson{guid, local_id, quality.original{url
  "https://fake-url.example.com/imputation-artifact-<asset>.wav", md5, size, artifact_guid,
  artifact_local_id, audio{bitrate, channel_count, codec, sample_rate}, original_uploader},
  default_display_name:"regenerate", asset_type:"imputation", is_bounced:false,
  is_global_asset:true, …same fields flattened}`, `isGlobalAsset:true, assetGuid, assetLocalId`;
  `voiceover.metadata.alignment` words `{word, startTime, endTime, speaker:{speakerId}, attrs:0}`;
  a `transcripts[]` scene (one tau, words joined by spaces, no punctuation) in `rootMediaFolder`;
  the ref in `rootMediaFileFolder`. Comp tau: `audioSegment{mediaRefId, offset:0, duration, gain:1,
  suppressAutoMerge:false, speed:1, effects:[]}`, `defaultSpeaker{speakerId}`, `overdubInfo{taskKey,
  taskData{backendVoiceId}, state:"done", gibberishCount:0, isRegeneration:false, requestedText,
  taskId, lipSyncState:"done"}`. Voice entry: `{type:"voice", id, name:"Narrator", color:"mango",
  backendVoiceId, consentStatus:"verified"}`.
- **Voices:** `GET /users/me/voices` returned 13,631 entries (97 `is_public` stock). "Narrator"
  (`8d32e6d8-…`) is the account owner's own voice clone (`owner_name` set, `is_public:false`, uvm provider).
- **Result in the app:** our clips (lib/overdub.ts + cli/add-narration.ts) show as AI-speaker
  clips with "Retry AI speech" / "Convert to audio" in the context menu and the activity badge
  reads "Activity complete".
- Still unread: `Te.Xb` regeneration headers; server-side quota error shape.
