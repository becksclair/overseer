export {
  cellularCallDirectionSchema,
  cellularCallStateEventSchema,
  cellularCallStateSchema,
  parseVocalisServerMessage,
  VOCALIS_CHANNELS,
  VOCALIS_DEFAULT_MAX_MESSAGE_BYTES,
  VOCALIS_DEFAULT_PORT,
  VOCALIS_FRAME_BYTES,
  VOCALIS_FRAME_MS,
  VOCALIS_FRAME_SAMPLES,
  VOCALIS_GATEWAY_PATH,
  VOCALIS_MDNS_SERVICE,
  VOCALIS_SAMPLE_RATE,
  VOCALIS_SNI,
  vocalisAudioControlMessageSchema,
  vocalisAudioControlSchema,
  vocalisHelloMessageSchema,
  vocalisStateMessageSchema,
  vocalisUsbAudioStateSchema,
  type CellularCallDirection,
  type CellularCallState,
  type CellularCallStateEvent,
  type VocalisAudioControl,
  type VocalisAudioControlMessage,
  type VocalisConnectionHealth,
  type VocalisConnectionStatus,
  type VocalisHelloMessage,
  type VocalisServerMessage,
  type VocalisStateMessage,
  type VocalisUsbAudioState,
} from "./protocol.ts";

export {
  createSystemMdnsDiscoveryAdapter,
  DEFAULT_IPV4_CACHE_TTL_MS,
  Ipv4EndpointCache,
  isValidIpv4,
  parseAvahiBrowseOutput,
  parseDnsSdAddressOutput,
  parseDnsSdBrowseInstances,
  parseDnsSdLookupOutput,
  parseTxtRecords,
  resolveVocalisEndpoint,
  type CachedIpv4Entry,
  type DiscoveredVocalisEndpoint,
  type Ipv4EndpointCacheOptions,
  type ResolvedVocalisEndpoint,
  type SystemMdnsDiscoveryOptions,
  type VocalisDiscoveryAdapter,
} from "./discovery.ts";

export {
  assertValidBearerToken,
  assertValidHttpHeader,
  assertValidHttpPath,
  assertValidSni,
  computeSpkiSha256FromCertDer,
  connectPinnedTls13,
  normalizeSpkiSha256,
  pinnedHttpsRequest,
  SpkiPinMismatchError,
  TlsVersionError,
  type PinnedHttpsRequestOptions,
  type PinnedHttpsResponse,
  type PinnedTlsConnectOptions,
} from "./pinned-tls.ts";

export {
  expectedFrameBytesForRate,
  int16ToPcm16LeBytes,
  Pcm16Resampler,
  PcmFrameChunker,
  pcm16LeBytesToInt16,
  VOCALIS_SILENCE_FRAME,
} from "./resampler.ts";

export {
  encodeMaskedClientFrame,
  VocalisGatewayClient,
  VocalisGatewayHttpError,
  type VocalisGatewayClientListeners,
  type VocalisGatewayClientOptions,
} from "./ws-client.ts";

export {
  createHttpOverseerSignalingClient,
  PhoneLineBridge,
  type ActiveBridgedCall,
  type HttpOverseerSignalingOptions,
  type OverseerCallCreateRequest,
  type OverseerCallEndRequest,
  type OverseerCallSignalingClient,
  type PhoneLineBridgeOptions,
  type WebRtcAudioPeer,
  type WebRtcAudioPeerFactory,
} from "./bridge.ts";

export { parseBridgeCliEnv, type BridgeCliConfig } from "./cli.ts";
