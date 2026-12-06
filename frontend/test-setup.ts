// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// Preloaded by bunfig.toml before every frontend test. `bun test` defaults to
// UTC, which hides local/UTC conversion bugs; run as a viewer in New York with
// the en-US locale instead (DST, a negative offset, and the M/d/yyyy + AM/PM
// locale formats the UI must never show).
process.env.TZ = "America/New_York";
process.env.LANG = "en_US.UTF-8";
process.env.LC_ALL = "en_US.UTF-8";
