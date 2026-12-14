interface Env {
  // set only in .dev.vars, for `wrangler dev`
  DEV_USER_EMAIL?: string;
  // a secret: comma-separated emails allowed in, checked behind Access
  ALLOWED_EMAILS?: string;
}
