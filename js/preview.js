import * as THREE from 'three/webgpu';
import { Fn, uniform, vec2, vec4, texture, screenUV, screenSize, mix, smoothstep, length, max, abs } from 'three/tsl';
import { seatedEye } from './layout.js';
import { LOOK_AT } from './rig.js';

const PREVIEW_FRAME_WIDTH = 320;
const PREVIEW_FRAME_HEIGHT = 180;

// "The view from this seat": while you point at a seat on the map, the room is also rendered
// from that seat into a small image, drawn into the map's preview window (an empty, framed
// element in the HTML) as part of the final picture.
export class SeatPreview {
  constructor(renderer, scene, element, { screen = null } = {}) {
    this.renderer = renderer;
    this.scene = scene;
    this.element = element;
    this.screen = screen;
    this.camera = new THREE.PerspectiveCamera(34, 2.39, 0.05, 120);
    this.target = new THREE.RenderTarget(16, 16, { type: THREE.HalfFloatType });
    this.rect = uniform(new THREE.Vector4(0, 0, 0, 0));
    this.opacity = uniform(0);
    this.seat = null;
    this.tween = null;
    this.videoFrameReady = false;
    this.videoTexture = new THREE.DataTexture(
      new Uint8Array(PREVIEW_FRAME_WIDTH * PREVIEW_FRAME_HEIGHT * 4),
      PREVIEW_FRAME_WIDTH,
      PREVIEW_FRAME_HEIGHT,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    this.videoTexture.colorSpace = THREE.SRGBColorSpace;
    this.videoTexture.flipY = true;
    this.videoTexture.minFilter = THREE.LinearFilter;
    this.videoTexture.magFilter = THREE.LinearFilter;
    this.videoTexture.needsUpdate = true;
    this.screenMaterial = new THREE.MeshBasicNodeMaterial();
    this.screenMaterial.colorNode = texture(this.videoTexture).rgb;
  }

  show(seat) {
    this.seat = seat;
    this.camera.position.copy(seatedEye(seat));
    this.camera.lookAt(LOOK_AT);
    this.tween?.kill();
    this.tween = gsap.to(this.opacity, { value: 1, duration: 0.25 });
  }

  hide() {
    this.tween?.kill();
    this.tween = gsap.to(this.opacity, { value: 0, duration: 0.2, onComplete: () => (this.seat = null) });
  }

  setVideoFrame(payload) {
    const width = Math.max(1, Math.round(Number(payload?.width) || 0));
    const height = Math.max(1, Math.round(Number(payload?.height) || 0));
    if (width !== PREVIEW_FRAME_WIDTH || height !== PREVIEW_FRAME_HEIGHT) return false;
    const source = payload?.pixels;
    const data = source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : ArrayBuffer.isView(source)
        ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
        : null;
    if (!data || data.byteLength !== width * height * 4) return false;
    this.videoTexture.image.data.set(data);
    this.videoTexture.needsUpdate = true;
    this.videoFrameReady = true;
    return true;
  }

  // Match the window's place and size on the page.
  layout() {
    const box = this.element.getBoundingClientRect();
    const visible = box.width > 0 && box.height > 0;
    this.rect.value.set(box.left / window.innerWidth, box.top / window.innerHeight, box.width / window.innerWidth, box.height / window.innerHeight);
    if (visible) {
      const dpr = Math.min(window.devicePixelRatio, 2);
      this.target.setSize(Math.round(box.width * dpr), Math.round(box.height * dpr));
      this.camera.aspect = box.width / box.height;
      this.camera.updateProjectionMatrix();
    }
  }

  render() {
    if (!this.seat || this.opacity.value < 0.001) return;
    this.renderer.setRenderTarget(this.target);
    const originalVisible = this.screen?.visible;
    const originalMaterial = this.screen?.material;
    if (this.screen && this.videoFrameReady) {
      this.screen.visible = true;
      this.screen.material = this.screenMaterial;
    }
    try {
      this.renderer.render(this.scene, this.camera);
    } finally {
      if (this.screen && this.videoFrameReady) {
        this.screen.visible = originalVisible;
        this.screen.material = originalMaterial;
      }
      this.renderer.setRenderTarget(null);
    }
  }

  // The final picture, with the preview drawn into its rounded window.
  composite(color) {
    return Fn(() => {
      const rect = this.rect;
      // A hidden window has no size: keep the maths finite so nothing else is affected.
      const extent = max(rect.zw, vec2(0.00001));
      const local = screenUV.sub(rect.xy).div(extent);
      const size = extent.mul(screenSize);
      const radius = 9;
      const p = local.sub(0.5).mul(size);
      const d = length(max(abs(p).sub(size.mul(0.5).sub(radius)), 0)).sub(radius);
      const mask = smoothstep(1, -1, d);
      const view = texture(this.target.texture, local);
      const inside = mix(vec4(0.012, 0.011, 0.011, 1), vec4(view.rgb, 1), this.opacity);
      return mix(color, inside, mask);
    })();
  }
}
