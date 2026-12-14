import { createRemoteJWKSet, jwtVerify } from "jose";

import { handleApi } from "./api";
import { allowedEmails, HttpError, json } from "./http";
import { handleMcp } from "./mcp";

// -----------------------------------------------------------------------------
// who is asking
// -----------------------------------------------------------------------------

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let jwksTeamDomain = "";

/**
 * Returns the signed-in user's email, from the token Cloudflare Access puts on
 * every request it lets through. The token is checked against the team's
 * public keys, so a request that reaches the Worker some other way (a
 * forged header, a URL Access doesn't cover) gets no further.
 */
const authenticate = async (request: Request, env: Env): Promise<string> => {
  const { hostname } = new URL(request.url);
  if (
    env.DEV_USER_EMAIL &&
    (hostname === "localhost" || hostname === "127.0.0.1")
  ) {
    // only ever set in .dev.vars for `wrangler dev`, where Access isn't in
    // front of the Worker. A `dev_user` cookie or header acts as someone
    // else, to try sharing locally.
    const other =
      request.headers.get("x-dev-user") ??
      request.headers.get("cookie")?.match(/(?:^|;\s*)dev_user=([^;]+)/)?.[1];
    return (
      other ? decodeURIComponent(other) : env.DEV_USER_EMAIL
    ).toLowerCase();
  }

  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    throw new HttpError(500, "Cloudflare Access isn't configured");
  }

  const token =
    request.headers.get("cf-access-jwt-assertion") ??
    request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  if (!token) {
    throw new HttpError(401, "Not signed in");
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, "");
  if (!jwks || jwksTeamDomain !== teamDomain) {
    jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
    jwksTeamDomain = teamDomain;
  }

  let email: unknown;
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: teamDomain,
      audience: env.ACCESS_AUD,
    });
    email = payload.email;
  } catch {
    throw new HttpError(401, "Invalid sign-in token");
  }
  if (typeof email !== "string" || !email) {
    throw new HttpError(401, "Sign-in token has no email");
  }
  email = email.toLowerCase();

  // a second check behind the Access policy, in case the policy ever gets
  // loosened by mistake
  const allowed = allowedEmails(env);
  if (allowed.length && !allowed.includes(email as string)) {
    throw new HttpError(403, "This account isn't allowed here");
  }

  return email as string;
};

const handler: ExportedHandler<Env> = {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      // AI tools can't sign in through Access, so Access lets /mcp through
      // and the MCP endpoint checks the user's AI token instead
      try {
        return await handleMcp(request, env);
      } catch (error) {
        if (error instanceof HttpError) {
          return json({ error: error.message }, error.status);
        }
        console.error(error);
        return json({ error: "Server error" }, 500);
      }
    }

    const isApi = url.pathname.startsWith("/api/");
    try {
      const user = await authenticate(request, env);
      if (!isApi) {
        return env.ASSETS.fetch(request);
      }
      if (
        request.method !== "GET" &&
        request.headers.get("x-requested-with") !== "excalidraw"
      ) {
        // a custom header can't be sent cross-site without a CORS preflight,
        // which this Worker never answers, so other sites can't make the
        // browser write here with the user's cookie
        throw new HttpError(403, "Missing request header");
      }
      return await handleApi(request, env, user, url);
    } catch (error) {
      if (error instanceof HttpError) {
        return isApi
          ? json(
              {
                error: error.message,
                ...(error.body ? { current: error.body } : {}),
              },
              error.status,
            )
          : new Response(error.message, { status: error.status });
      }
      console.error(error);
      return isApi
        ? json({ error: "Server error" }, 500)
        : new Response("Server error", { status: 500 });
    }
  },
};

export default handler;
