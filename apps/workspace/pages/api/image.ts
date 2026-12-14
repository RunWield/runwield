import type { APIRoute } from "astro";

import { reviewImageApi } from "@runwield/browser-review/routes/api/review-image-handlers";

export const GET: APIRoute = async ({ request }) => await reviewImageApi(request);
