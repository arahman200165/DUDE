import SerializerSelector from '@fastify/fast-json-stringify-compiler';

type Compile = ReturnType<ReturnType<typeof SerializerSelector>>;
type Serializer = ReturnType<Compile>;

/**
 * Compiled response serializers, shared by every Hub in this process, keyed by the schema object.
 *
 * Fastify compiles one serializer per route and status code (about 1,500 for the Hub), and every compile builds an
 * Ajv instance. Each Hub's routes pass the same module-level contract schemas, so a process that starts a second Hub
 * (every test file does, many times over) recompiled them all, and the compiles slowed down as earlier Hubs stayed
 * reachable: a Hub start went from 1 s to 6 s over eight starts and loaded CI runners timed out. A serializer is a
 * pure function of its schema, so it is compiled once per schema object. Only used while no shared schema is
 * registered with `addSchema` (the Hub registers none), since a `$ref` into one would make the result depend on it.
 */
const COMPILED = new WeakMap<object, Serializer>();

export function cachedSerializerFactory(): ReturnType<typeof SerializerSelector> {
  const build = SerializerSelector();
  return (externalSchemas, serializerOpts) => {
    const compile = build(externalSchemas, serializerOpts);
    const shared = externalSchemas != null && Object.keys(externalSchemas).length > 0;
    const noOptions = serializerOpts === undefined || Object.keys(serializerOpts).length === 0;
    if (shared || !noOptions) return compile;
    return (route) => {
      const key = route.schema as object;
      let serializer = COMPILED.get(key);
      if (serializer === undefined) {
        serializer = compile(route);
        COMPILED.set(key, serializer);
      }
      return serializer;
    };
  };
}
