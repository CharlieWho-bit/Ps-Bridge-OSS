// UXP does not expose the full browser encoding API. Use a maintained polyfill,
// loaded before PNG dependencies instantiate their text decoders.
import { TextEncoder as Encoder, TextDecoder as Decoder } from '@kayahr/text-encoding/no-encodings';
import '@kayahr/text-encoding/encodings/windows-1252.js';
const globals=globalThis as any;
if(!globals.TextEncoder)globals.TextEncoder=Encoder;
if(!globals.TextDecoder)globals.TextDecoder=Decoder;
