// Image-to-video models the app can use for scene clips, and what each one accepts
// (Kling: who_am_i → image_to_video; Higgsfield: models_explore get).
export const CLIP_MODELS = {
  'kling-video-v4_0': {
    provider: 'kling', label: 'Kling 4.0 (latest)', maxDuration: 30, input: 'first_image',
    multiShot: false, audio: false, elements: 0, aspect: false, // follows the start image's shape
  },
  'kling-video-v3_0': {
    provider: 'kling', label: 'Kling 3.0', maxDuration: 15, input: 'first_image',
    multiShot: true, audio: true, elements: 3, aspect: false,
  },
  'kling-video-v3_0_omni': {
    provider: 'kling', label: 'Kling 3.0 Omni', maxDuration: 15, input: 'image_1',
    multiShot: true, audio: true, elements: 7, aspect: true,
  },
  // Higgsfield Seedance 2.5: start frame = the scene image (role start_image, mode omni_reference), 4–30 s.
  seedance_2_5: {
    provider: 'higgsfield', label: 'Higgsfield Seedance 2.5', minDuration: 4, maxDuration: 30, input: 'start_image',
    multiShot: false, audio: true, elements: 0, aspect: true,
  },
};

export const modelInfo = (model) => CLIP_MODELS[model] || CLIP_MODELS['kling-video-v3_0'];

// The longest clip the chosen model makes — scene re-timing and splitting follow it.
let current = 15;
export const clipMax = () => current;
export function setClipModel(model) { current = modelInfo(model).maxDuration; return current; }
