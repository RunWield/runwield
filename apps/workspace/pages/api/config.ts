import type { APIRoute } from "astro";

import { reviewLocalConfigApi } from "@runwield/browser-review/routes/api/review-file-handlers";

export const POST: APIRoute = () => reviewLocalConfigApi();
