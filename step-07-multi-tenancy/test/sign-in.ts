import { useToken } from "./helpers";
import { connect } from "./oauth";

// Every test file starts signed in as its own new user, so the existing
// tools tests call /mcp the way a connected client does: with a token.
const { accessToken } = await connect("Test user", `test-${crypto.randomUUID()}@example.com`);
useToken(accessToken);
