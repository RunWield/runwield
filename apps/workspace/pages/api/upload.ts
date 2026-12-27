import type { APIRoute } from "astro";

import { reviewImageUploadApi } from "@runwield/browser-review/routes/api/review-image-handlers";

export const POST: APIRoute = async ({ request }) => await reviewImageUploadApi(request);
