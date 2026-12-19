// The Anthropic connection's options as its card and the model listing read
// them (`anthropicOptions`): the defaults under anything a row leaves out or
// stores wrong, as the backend's `Options::parse` reads them.

import { describe, expect, it } from "vitest";
import { anthropicOptions, DEFAULT_ANTHROPIC_OPTIONS } from "./anthropic";

describe("the Anthropic connection's options", () => {
  it("default to fallbacks on and the stored key", () => {
    expect(DEFAULT_ANTHROPIC_OPTIONS).toEqual({ fallbacks: true, machine_auth: false });
    expect(anthropicOptions(undefined)).toEqual(DEFAULT_ANTHROPIC_OPTIONS);
    expect(anthropicOptions({ options_json: null })).toEqual(DEFAULT_ANTHROPIC_OPTIONS);
  });

  it("take what the row stores, each value on its own", () => {
    expect(anthropicOptions({ options_json: '{"machine_auth":true}' })).toEqual({ fallbacks: true, machine_auth: true });
    expect(anthropicOptions({ options_json: '{"fallbacks":false,"machine_auth":false}' })).toEqual({
      fallbacks: false,
      machine_auth: false,
    });
  });

  it("ignore what isn't a boolean, or isn't JSON at all", () => {
    expect(anthropicOptions({ options_json: '{"fallbacks":"no"}' })).toEqual(DEFAULT_ANTHROPIC_OPTIONS);
    expect(anthropicOptions({ options_json: "[true]" })).toEqual(DEFAULT_ANTHROPIC_OPTIONS);
    expect(anthropicOptions({ options_json: "{oops" })).toEqual(DEFAULT_ANTHROPIC_OPTIONS);
  });
});
