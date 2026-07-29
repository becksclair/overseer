export const OVERSEER_AUDIO_ROLE = "Assistant";
export const PULSE_MEDIA_ROLE_ENV = "PULSE_PROP_media.role";

export function configureProcessAudioRole(environment: NodeJS.ProcessEnv): void {
  environment[PULSE_MEDIA_ROLE_ENV] = OVERSEER_AUDIO_ROLE;
}
