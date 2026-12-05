import { Object3D } from 'three';

class CSS3DObject extends Object3D {
  constructor(element = document.createElement('div')) {
    super();
    this.isCSS3DObject = true;
    this.element = element;
    this.element.style.position = 'absolute';
    this.element.style.pointerEvents = 'auto';
    this.element.style.userSelect = 'none';
    this.element.setAttribute('draggable', false);
    this.addEventListener('removed', () => {
      this.traverse((object) => {
        if (object.element && object.element.parentNode !== null) object.element.remove();
      });
    });
  }

  copy(source, recursive) {
    super.copy(source, recursive);
    this.element = source.element.cloneNode(true);
    return this;
  }
}

const epsilon = (value) => (Math.abs(value) < 1e-10 ? 0 : value);

function cameraMatrix(matrix) {
  const e = matrix.elements;
  return `matrix3d(${epsilon(e[0])},${epsilon(-e[1])},${epsilon(e[2])},${epsilon(e[3])},`
    + `${epsilon(e[4])},${epsilon(-e[5])},${epsilon(e[6])},${epsilon(e[7])},`
    + `${epsilon(e[8])},${epsilon(-e[9])},${epsilon(e[10])},${epsilon(e[11])},`
    + `${epsilon(e[12])},${epsilon(-e[13])},${epsilon(e[14])},${epsilon(e[15])})`;
}

function objectMatrix(matrix) {
  const e = matrix.elements;
  return `translate(-50%,-50%) matrix3d(${epsilon(e[0])},${epsilon(e[1])},${epsilon(e[2])},${epsilon(e[3])},`
    + `${epsilon(-e[4])},${epsilon(-e[5])},${epsilon(-e[6])},${epsilon(-e[7])},`
    + `${epsilon(e[8])},${epsilon(e[9])},${epsilon(e[10])},${epsilon(e[11])},`
    + `${epsilon(e[12])},${epsilon(e[13])},${epsilon(e[14])},${epsilon(e[15])})`;
}

class CSS3DRenderer {
  constructor({ element = document.createElement('div') } = {}) {
    let width = 0;
    let height = 0;
    let halfWidth = 0;
    let halfHeight = 0;
    const cache = { camera: '', objects: new WeakMap() };

    this.domElement = element;
    this.domElement.style.overflow = 'hidden';

    const view = document.createElement('div');
    view.style.transformOrigin = '0 0';
    view.style.pointerEvents = 'none';
    this.domElement.appendChild(view);

    const cameraElement = document.createElement('div');
    cameraElement.style.transformStyle = 'preserve-3d';
    view.appendChild(cameraElement);

    this.getSize = () => ({ width, height });

    this.setSize = (nextWidth, nextHeight) => {
      width = nextWidth;
      height = nextHeight;
      halfWidth = width / 2;
      halfHeight = height / 2;
      this.domElement.style.width = `${width}px`;
      this.domElement.style.height = `${height}px`;
      view.style.width = `${width}px`;
      view.style.height = `${height}px`;
      cameraElement.style.width = `${width}px`;
      cameraElement.style.height = `${height}px`;
    };

    const hide = (object) => {
      if (object.isCSS3DObject) object.element.style.display = 'none';
      object.children.forEach(hide);
    };

    const renderObject = (object, scene, camera) => {
      if (!object.visible) {
        hide(object);
        return;
      }
      if (object.isCSS3DObject) {
        const visible = object.layers.test(camera.layers);
        const element = object.element;
        element.style.display = visible ? '' : 'none';
        if (visible) {
          object.onBeforeRender(this, scene, camera);
          const style = objectMatrix(object.matrixWorld);
          if (cache.objects.get(object) !== style) {
            element.style.transform = style;
            cache.objects.set(object, style);
          }
          if (element.parentNode !== cameraElement) cameraElement.appendChild(element);
          object.onAfterRender(this, scene, camera);
        }
      }
      object.children.forEach((child) => renderObject(child, scene, camera));
    };

    this.render = (scene, camera) => {
      if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
      if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
      const fov = camera.projectionMatrix.elements[5] * halfHeight;
      const cameraCss = `translateZ(${fov}px) ${cameraMatrix(camera.matrixWorldInverse)}`;
      const style = `perspective(${fov}px) ${cameraCss} translate(${halfWidth}px,${halfHeight}px)`;
      if (cache.camera !== style) {
        cameraElement.style.transform = style;
        cache.camera = style;
      }
      renderObject(scene, scene, camera);
    };
  }
}

export { CSS3DObject, CSS3DRenderer };
