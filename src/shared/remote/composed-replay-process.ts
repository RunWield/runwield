import { ProjectStoreClient, type ProjectStoreRequest } from "@runwield/plans/project-store-wire";
import { authenticatedProjectStoreRequest } from "./project-store-request.ts";
const [endpoint, credential, json] = process.argv.slice(2);
const request: ProjectStoreRequest = JSON.parse(json);
console.log(
    JSON.stringify(
        await new ProjectStoreClient(authenticatedProjectStoreRequest(endpoint, credential), request.binding).execute(
            request.command,
        ),
    ),
);
