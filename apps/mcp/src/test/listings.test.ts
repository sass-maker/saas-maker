import { hostedViews } from "../hosted-views.js";
import { visibleCall } from "../tool-views.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { HOSTED_ROUTES, routeForActivation } from "../hosted.js";
import { configuredWriteProducts } from "../activation-config.js";

interface Listing {
  id: string;
  logo: string;
  mcpUrl: string;
  endpointWithheld?: true;
  oauthResource?: string;
  challengeSecret: string;
  starterPrompts: string[];
  reviewFixture?: string;
  tests: {
    positive: Array<{ expectedResult?: string; expectedTool?: string; prompt?: string }>;
    negative: Array<{ expectedBehavior?: string; prompt?: string; reason?: string }>;
  };
  website: string;
  support: string;
  privacy: string;
  terms: string;
}

test("all ten listing packages are complete and independently verifiable", async () => {
  const path = new URL("../../docs/listings/plugins.json", import.meta.url);
  const manifest = JSON.parse(await readFile(path, "utf8")) as { plugins: Listing[] };
  assert.equal(manifest.plugins.length, 10);

  const ids = new Set<string>();
  const hosts = new Set<string>();
  const challenges = new Set<string>();
  for (const listing of manifest.plugins) {
    assert.equal(ids.has(listing.id), false);
    ids.add(listing.id);
    assert.ok(listing.starterPrompts.length >= 3);
    assert.equal(listing.tests.positive.length, 5);
    assert.equal(listing.tests.negative.length, 3);
    for (const evaluation of listing.tests.positive) {
      assert.ok(evaluation.prompt?.trim());
      assert.ok(evaluation.expectedTool?.trim());
      assert.ok(evaluation.expectedResult?.trim());
    }
    for (const evaluation of listing.tests.negative) {
      assert.ok(evaluation.prompt?.trim());
      assert.ok(evaluation.expectedBehavior?.trim());
      assert.ok(evaluation.reason?.trim());
    }
    assert.match(listing.logo, /^assets\/[a-z0-9-]+\.png$/u);
    const logo = await readFile(new URL(`../../docs/listings/${listing.logo}`, import.meta.url));
    assert.ok(logo.byteLength > 0);
    for (const value of [listing.website, listing.support, listing.privacy, listing.terms]) {
      assert.equal(new URL(value).protocol, "https:");
    }

    const url = new URL(listing.mcpUrl);
    assert.equal(hosts.has(url.hostname), false);
    hosts.add(url.hostname);
    assert.equal(challenges.has(listing.challengeSecret), false);
    challenges.add(listing.challengeSecret);

    const route = HOSTED_ROUTES[url.pathname];
    assert.ok(route);
    assert.equal(route.id, listing.id);
    assert.deepEqual(route.hosts, [url.hostname]);
    assert.equal(route.challengeSecret, listing.challengeSecret);
    assert.equal(route.oauthAudience, listing.oauthResource);
    assert.equal(route.endpointWithheld, listing.endpointWithheld);
    if (route.audience === "personal") assert.ok(listing.reviewFixture?.trim());
    if (listing.id === "calorie") {
      const enabled = routeForActivation(route, configuredWriteProducts());
      const names = enabled.kind === "adapter" ? Object.keys(enabled.app.tools) : Object.keys(enabled.toolScopes ?? {});
      for (const evaluation of listing.tests.positive) assert.ok(names.some(name => visibleCall(hostedViews(route.id) ?? {},name,{}).name === evaluation.expectedTool));
    }
  }
});


test("listing support follows the owning product and shared gateway", async () => {
  const path = new URL("../../docs/listings/plugins.json", import.meta.url);
  const manifest = JSON.parse(await readFile(path, "utf8")) as { plugins: Listing[] };
  assert.deepEqual(Object.fromEntries(manifest.plugins.map(({ id, support }) => [id, support])), {
    calorie: "https://github.com/Significant-Hobbies/calorie/issues",
    "anime-list": "https://github.com/Significant-Hobbies/anime-list/issues",
    "anime-list-public": "https://github.com/Significant-Hobbies/anime-list/issues",
    starboard: "https://github.com/Codevetter/starboard/issues",
    "high-signal": "https://github.com/High-Signal-App/high-signal/issues",
    "significant-hobbies": "https://github.com/Significant-Hobbies/significanthobbies/issues",
    "research-papers": "https://github.com/High-Signal-App/research-papers/issues",
    "swe-interview-prep": "https://github.com/Significant-Hobbies/swe-interview-prep/issues",
    "saas-maker": "https://github.com/sass-maker/saas-maker/issues",
    drank: "https://github.com/sass-maker/saas-maker/issues",
  });
});
