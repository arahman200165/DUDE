import fc from 'fast-check';
import { neverThrows } from "../../../../../../tests/property-harness";
import { diffConfigFiles, type ConfigFormat } from "@dude-devtools/tool-engine/tools/config-file-comparator/config-file-comparator-logic";

describe('diffConfigFiles properties', () => {
  it('never throws on arbitrary texts in each supported format', () => {
    const inputs = fc.tuple(fc.string({ maxLength: 200 }), fc.string({ maxLength: 200 }), fc.constantFrom<ConfigFormat>('env', 'ini', 'properties'));
    neverThrows(([before, after, format]: [string, string, ConfigFormat]) => diffConfigFiles(before, after, format), inputs, {
      assertShape: (result) => expect(typeof (result as ReturnType<typeof diffConfigFiles>).ok).toBe('boolean'),
    });
  });
});
