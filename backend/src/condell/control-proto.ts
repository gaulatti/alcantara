/** The vendored copy of condell#1's proto/condell/v1/control.proto, kept as text because the Nest build ships only src/proto/*.proto. */
export const CONDELL_CONTROL_PROTO = `syntax = "proto3";
package condell.v1;

service StreamControl {
  rpc Capabilities(CapabilitiesRequest) returns (condell.v1.Capabilities);      // no auth
  rpc Apply(ApplyRequest)   returns (StreamStatus);                   // condell:stream:apply
  rpc Get(GetRequest)       returns (StreamStatus);                   // condell:stream:read
  rpc List(ListRequest)     returns (ListResponse);                   // condell:stream:read
  rpc Stop(StopRequest)     returns (StreamStatus);                   // condell:stream:stop
  // croccante#68 (pinned): the recordings of a stream. A service without them answers UNIMPLEMENTED.
  rpc ListRecordings(ListRecordingsRequest) returns (ListRecordingsResponse);   // condell:stream:apply
  rpc ReadRecording(ReadRecordingRequest)   returns (stream ReadRecordingChunk); // condell:stream:apply
}

message Capabilities { string contract = 1;            // "condell/v1"
  repeated Role roles = 2; string service_name = 3; string service_version = 4;
  int32 max_streams = 5; string ingest_rtmp_url = 6; repeated string output_schemes = 7; }  // rtmp, rtmps, srt, icecast
enum Role { ROLE_UNSPECIFIED = 0; DELIVER = 1; DISTRIBUTE = 2; RENDER = 3; }

message ApplyRequest { Order order = 1; }
message Order {
  string stream_id = 1;             // ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$, opaque
  Role role = 2;
  int64 generation = 3;             // strictly increasing per stream and holder; fencing
  int32 lease_seconds = 4;          // 30..3600
  oneof spec { DeliverSpec deliver = 10; DistributeSpec distribute = 11; RenderSpec render = 12; }
  repeated Target outputs = 5;      // distribute and render: 1..20; deliver: none
  Fallback fallback = 6;            // optional {url, sha256}
  map<string,string> labels = 7;    // opaque
}
message DeliverSpec { Kind kind = 1; bool hls = 2; bool icecast_aac = 3; bool icecast_mp3 = 4; string now_playing_url = 5; }
enum Kind { KIND_UNSPECIFIED = 0; TV = 1; RADIO = 2; }
message DistributeSpec {}                                             // input is the service's RTMP ingest
message RenderSpec { oneof source { WebSource web = 1; RadioAutomation radio_automation = 2; }
  int32 width = 3; int32 height = 4; int32 fps = 5; int32 video_kbps = 6; int32 audio_kbps = 7; }
message WebSource { string url = 1; }
message RadioAutomation { string ref = 1; }
message Target { string id = 1; string url = 2;                       // rtmp(s)/srt/icecast URL without a key
  oneof credential { string key = 3; SecretRef key_ref = 4; } }
message SecretRef { string provider = 1; string secret_id = 2; string field = 3; }   // provider "aws-secretsmanager"
message Fallback { string url = 1; string sha256 = 2; }

message StreamStatus { string stream_id = 1; int64 generation = 2; State state = 3;
  string holder_principal_id = 4;   // from Pompeii's decision; this is the service's answer to "who owns what"
  string lease_expires_at = 5; string publish_url = 6;                // publish_url never contains a key
  bool input_connected = 7; string input_since = 8; repeated TargetStatus outputs = 9; }
enum State { STATE_UNSPECIFIED = 0; ACCEPTED = 1; WAITING_FOR_SIGNAL = 2; LIVE = 3; STANDBY = 4; FAILED = 5; EXPIRED = 6; }
message TargetStatus { string id = 1; State state = 2; string last_error = 3; }   // never a key
message GetRequest { string stream_id = 1; }
message ListRequest { bool all_holders = 1; }  // all_holders needs condell:stream:admin; otherwise the caller's streams only
message ListResponse { repeated StreamStatus streams = 1; }
message StopRequest { string stream_id = 1; int64 generation = 2; }
message CapabilitiesRequest {}
message ListRecordingsRequest { string stream_id = 1; }
message ListRecordingsResponse { repeated Recording recordings = 1;     // the parts, newest first
  repeated WholeRecording whole_recordings = 2; }                     // one per label, newest first; none from an older service
message WholeRecording { string id = 1; string state = 2;             // the label; recording, finalizing, complete, partial, failed
  string started_at = 3; string ended_at = 4;                         // RFC 3339, empty when unknown
  int64 byte_length = 5; int64 duration_ms = 6;                       // of the file ReadRecording serves for this id
  int64 parts = 7; int64 discontinuities = 8;                         // joins where the capture did not run on
  repeated string part_ids = 9; }                                     // oldest first
message Recording { string id = 1; string state = 2;                  // recording, finalizing, complete, partial, failed
  string started_at = 3; string ended_at = 4;                         // RFC 3339, empty when unknown
  int64 byte_length = 5; int64 duration_ms = 6; string sha256 = 7;
  string label = 8; }                                                 // the order's recording.id
message ReadRecordingRequest { string stream_id = 1; string recording_id = 2; int64 offset = 3; }
message ReadRecordingChunk { bytes data = 1; int64 offset = 2; }      // data at most 1 MiB
`;
