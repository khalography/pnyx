// web/lib/redis.ts - shared Upstash Redis client for GovDAO Digest.
//
// Built with @upstash/redis (HTTP/REST based, made for serverless). It
// reads its credentials from the environment, no values in code:
//
//   UPSTASH_REDIS_REST_URL
//   UPSTASH_REDIS_REST_TOKEN
//
// Locally those live in web/.env (never committed). On Vercel they are
// project env vars; in GitHub Actions they are repo secrets. Import it
// from the API functions, for example:
//
//   const { redis } = require("../lib/redis");
//
// Note the existing web/api/store.js still talks to the same database
// over raw REST fetch; this client is the SDK way in for new code, and
// store.js can be moved onto it later. Both point at the same database,
// so keys written by one are visible to the other.
//
// Pattern from the Upstash docs:
// https://upstash.com/docs/redis/quickstarts/nextjs-app-router

import { Redis } from "@upstash/redis";

// Reads UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN from the
// environment. Throws at import time if either is missing, so a
// misconfigured deploy fails loudly instead of silently losing state.
export const redis = Redis.fromEnv();
