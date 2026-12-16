# Skill Forge

## 10x-Team project state: Google Drive is the source of truth

The `.10x/` folder is git-ignored and lives only in the session container. The durable copy
is the Google Drive folder **"Skill Forge"** (My Drive root), accessed through the Google Drive connector.

- Drive folder ID: `1FOyvNYDArLb2BXtOhNrg3rMjLQjzYOQL`
- Drive `adrs` subfolder ID: `1Oowz5rXB7wBXavmI4buzs4XT269FAUT1`
- Files: `decisions.md`, `status.md`, `handoff.md` (folder root), and any ADRs in `adrs/`.
  Find them by searching `parentId = '<folder ID>'`; file IDs change on every sync, so never hard-code them.

### At the start of every session (once, before any 10x-Team role acts)
1. List the Drive folder and the `adrs` subfolder (`search_files` with `parentId`, `trashed = false`).
2. Read each file with `read_file_content` and write it to the matching path under `.10x/`
   (create `.10x/adrs/` if needed). Drive wins over any local copy.
3. If a file name appears more than once, use the newest `modifiedTime` and trash the older ones.

### At the end of every session (or when the user says they are done)
The connector cannot overwrite file contents, so each sync replaces the files:
1. For every file under `.10x/` (skip `.gitkeep`) that changed this session, upload it with `create_file`
   into the matching Drive folder: same title, `contentMimeType: text/markdown`,
   `disableConversionToGoogleType: true`.
2. Only after every upload succeeds, `trash_file` the previous Drive copies of those files.
3. Tell the user which files were synced.
