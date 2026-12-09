import { GenericGeminiClient } from "../../src/clients/gemini";
import { GenericAnthropicClient } from "../../src/clients/anthropic";

const tool: any = {
  type: "function",
  function: {
    name: "listAgents",
    description: "List agents",
    parameters: {
      type: "object",
      positional: true,
      usesContext: true,
      additionalProperties: false,
      properties: {
        // a real argument that happens to share a name with an internal flag
        positional: { type: "string", description: "real arg" },
        nested: {
          type: "object",
          additionalProperties: false,
          properties: { usesContext: { type: "boolean" } },
        },
      },
      required: [],
    },
  },
};

describe("tool schema cleaning strips internal knowhow flags", () => {
  it("Gemini: drops positional/usesContext flags but keeps same-named properties", () => {
    const client = new GenericGeminiClient("test-key");
    const [t] = client.transformTools([tool]) as any[];
    const params = t.functionDeclarations[0].parameters;
    expect(params.usesContext).toBeUndefined();
    expect(params.positional).toBeUndefined();
    expect(params.additionalProperties).toBeUndefined();
    expect(params.properties.positional).toEqual({
      type: "STRING",
      description: "real arg",
    });
    expect(params.properties.nested.additionalProperties).toBeUndefined();
    expect(params.properties.nested.properties.usesContext).toEqual({
      type: "BOOLEAN",
    });
  });

  it("Anthropic: drops positional/usesContext flags but keeps same-named properties", () => {
    const client = new GenericAnthropicClient("test-key");
    const [t] = (client as any).transformTools([tool]);
    const schema = t.input_schema;
    expect(schema.usesContext).toBeUndefined();
    expect(schema.positional).toBeUndefined();
    expect(schema.properties.positional).toEqual({
      type: "string",
      description: "real arg",
    });
    expect(schema.properties.nested.properties.usesContext).toEqual({
      type: "boolean",
    });
  });
});

describe("Gemini drops required entries that aren't declared properties", () => {
  it("filters undefined names from required (top-level and nested)", () => {
    const client = new GenericGeminiClient("test-key");
    const badTool: any = {
      type: "function",
      function: {
        name: "getPixelColor",
        parameters: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            // a real property literally named "required" must not be confused
            opts: {
              type: "object",
              properties: { required: { type: "boolean" } },
              required: ["required", "ghost"],
            },
          },
          required: ["x", "y", "expectedWindowId"],
        },
      },
    };
    const [t] = client.transformTools([badTool]) as any[];
    const params = t.functionDeclarations[0].parameters;
    expect(params.required).toEqual(["x", "y"]);
    expect(params.properties.opts.required).toEqual(["required"]);
    expect(params.properties.opts.properties.required).toEqual({ type: "BOOLEAN" });
  });

  it("removes required entirely when nothing valid remains", () => {
    const client = new GenericGeminiClient("test-key");
    const [t] = client.transformTools([
      {
        type: "function",
        function: {
          name: "noProps",
          parameters: { type: "object", properties: {}, required: ["ghost"] },
        },
      } as any,
    ]) as any[];
    expect(t.functionDeclarations[0].parameters.required).toBeUndefined();
  });
});
