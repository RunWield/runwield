import type { APIRoute } from "astro";

import { reviewFileContentApi } from "@runwield/browser-review/routes/api/review-file-handlers";

export const GET: APIRoute = async ({ request }) => await reviewFileContentApi(request);
