// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AuthUser } from "../middleware/authenticate";
import type { ErrorPayload } from "../utils/errors";

declare module "elysia" {
  interface SingletonBase {
    derive: SingletonBase["derive"] & {
      authUser: AuthUser | null;
      _authError: ErrorPayload | null;
      _authStatus?: number;
    };
  }
}
