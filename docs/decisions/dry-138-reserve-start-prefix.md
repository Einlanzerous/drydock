# `ddstart_` is refused before it exists (DRY-138)

> **Superseded by DRY-139**, which added the token: see
> [dry-111-start-token.md](dry-111-start-token.md). `ddstart_` is now an audience,
> `access-token.mts` issues one, and a record on file is honoured. What follows
> is still true only of a `ddstart_` credential that is not on file.

Step 1 of DRY-111's plan. A daemon with auth off treats a credential it does not
recognise as the owner, so the prefix of the coming `start` token is reserved and
released ahead of the token. Every `ddstart_` credential, in the header or in
`?token=`, is a 401 on every route and socket in all three auth modes. The routes
open to anyone still answer.

## What was decided

- **Reserved, not an audience.** `ddstart_` is in `RESERVED_PREFIXES`, apart from
  `PREFIXES`. It is noticed like any access token and resolves to nobody, so a
  matching `start` record on file is inert. `access-token.mts` cannot issue one,
  and keeps such a record when it rewrites the file.
- **`reader.ts` asks for each kind by name.** It gave anything that was not
  `answer` the read routes. A holder of neither kind is now a 401.

## For whoever adds the kind

- Move the prefix into `PREFIXES`. That alone makes `holder()` honour the record.
- `handleUpgrade` tells a holder of another kind 403, not 401.
- `parseRecord` keeps only the fields it knows. A field added to a `start` record
  is dropped when a build from before it rewrites the file.

## Verify

`scripts/verify/start-prefix.mts`; rig and counts in the README there.
