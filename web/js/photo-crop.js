import { closeModalDialog, openModalDialog } from './dialog.js';
import { bi } from './i18n.js';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const MAX_CROP_EDGE = 2048;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function cropField(name, label, min) {
  return `
    <label class="photo-crop__field" for="photo-crop-${name}">
      <span>${label}</span>
      <input class="field__input" id="photo-crop-${name}" type="number" min="${min}" step="1" inputmode="numeric">
    </label>`;
}

function createDialog() {
  const dialog = document.createElement('dialog');
  dialog.id = 'photo-crop-dialog';
  dialog.className = 'photo-crop';
  dialog.setAttribute('closedby', 'any');
  dialog.setAttribute('aria-labelledby', 'photo-crop-title');
  dialog.setAttribute('aria-describedby', 'photo-crop-instructions');
  dialog.innerHTML = `
    <h2 class="photo-crop__title" id="photo-crop-title" tabindex="-1" autofocus>${bi('Crop photo', 'قصّ الصورة')}</h2>
    <p class="photo-crop__description" id="photo-crop-instructions">
      ${bi('Drag a box around the item you want to find, or enter the crop dimensions below.', 'ارسم إطارًا حول المنتج الذي تريد العثور عليه، أو أدخل أبعاد القصّ أدناه.')}
    </p>
    <div class="photo-crop__preview">
      <div class="photo-crop__photo">
        <canvas role="img" aria-label="${bi('Uploaded photo preview', 'معاينة الصورة المرفوعة')}"></canvas>
        <div class="photo-crop__selection" hidden aria-hidden="true"></div>
      </div>
    </div>
    <fieldset class="photo-crop__fields">
      <legend>${bi('Crop area in pixels', 'منطقة القصّ بالبكسل')}</legend>
      <div class="photo-crop__field-grid">
        ${cropField('x', bi('Left offset', 'المسافة من اليسار'), 0)}
        ${cropField('y', bi('Top offset', 'المسافة من الأعلى'), 0)}
        ${cropField('width', bi('Width', 'العرض'), 1)}
        ${cropField('height', bi('Height', 'الارتفاع'), 1)}
      </div>
    </fieldset>
    <p class="photo-crop__error" role="status" hidden></p>
    <div class="photo-crop__actions">
      <button type="button" class="btn btn--subtle" id="photo-crop-cancel">${bi('Cancel', 'إلغاء')}</button>
      <button type="button" class="btn btn--outline" id="photo-crop-original">${bi('Search full photo', 'ابحث بالصورة كاملة')}</button>
      <button type="button" class="btn btn--cobalt" id="photo-crop-submit">${bi('Search crop', 'ابحث بالجزء المحدد')}</button>
    </div>`;
  return dialog;
}

function limit(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

async function cropImage(file, bitmap, crop) {
  const scale = Math.min(1, MAX_CROP_EDGE / Math.max(crop.width, crop.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(crop.width * scale));
  canvas.height = Math.max(1, Math.round(crop.height * scale));
  const context = canvas.getContext('2d', { alpha: false });
  // Match the search service's white background for transparent uploads.
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  if (!blob || blob.size > MAX_BYTES) throw new Error('Could not encode the crop');
  const name = file.name.replace(/\.[^.]+$/, '') || 'photo';
  return new File([blob], `${name}-crop.jpg`, { type: blob.type });
}

function editCrop(file, bitmap) {
  const dialog = createDialog();
  const photo = dialog.querySelector('.photo-crop__photo');
  const preview = photo.querySelector('canvas');
  const selection = dialog.querySelector('.photo-crop__selection');
  const cancel = dialog.querySelector('#photo-crop-cancel');
  const original = dialog.querySelector('#photo-crop-original');
  const submit = dialog.querySelector('#photo-crop-submit');
  const error = dialog.querySelector('.photo-crop__error');
  const inputs = Object.fromEntries(['x', 'y', 'width', 'height'].map((name) => [
    name, dialog.querySelector(`#photo-crop-${name}`),
  ]));
  const fullWidth = bitmap.width;
  const fullHeight = bitmap.height;
  const previewScale = Math.min(1, 960 / Math.max(fullWidth, fullHeight));
  let crop = { x: 0, y: 0, width: fullWidth, height: fullHeight };
  let drag = null;
  let processing = false;
  let result = null;

  preview.width = Math.max(1, Math.round(fullWidth * previewScale));
  preview.height = Math.max(1, Math.round(fullHeight * previewScale));
  photo.style.setProperty('--crop-photo-ratio', fullWidth / fullHeight);
  const context = preview.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, preview.width, preview.height);

  function render() {
    const changed = crop.width !== fullWidth || crop.height !== fullHeight;
    selection.hidden = !changed;
    Object.assign(selection.style, {
      left: `${crop.x / fullWidth * 100}%`,
      top: `${crop.y / fullHeight * 100}%`,
      width: `${crop.width / fullWidth * 100}%`,
      height: `${crop.height / fullHeight * 100}%`,
    });
    inputs.x.max = fullWidth - 1;
    inputs.y.max = fullHeight - 1;
    inputs.width.max = fullWidth - crop.x;
    inputs.height.max = fullHeight - crop.y;
    for (const name of Object.keys(inputs)) inputs[name].value = crop[name];
    submit.disabled = processing || !changed;
  }

  for (const [name, input] of Object.entries(inputs)) {
    input.addEventListener('change', () => {
      if (Number.isFinite(input.valueAsNumber)) {
        crop[name] = limit(input.valueAsNumber, Number(input.min), Number(input.max));
        crop.width = Math.min(crop.width, fullWidth - crop.x);
        crop.height = Math.min(crop.height, fullHeight - crop.y);
      }
      error.hidden = true;
      render();
    });
  }

  function imagePoint(event) {
    const rect = photo.getBoundingClientRect();
    return {
      x: limit((event.clientX - rect.left) / rect.width * fullWidth, 0, fullWidth),
      y: limit((event.clientY - rect.top) / rect.height * fullHeight, 0, fullHeight),
    };
  }

  photo.addEventListener('pointerdown', (event) => {
    if (drag || processing || event.button !== 0) return;
    drag = { id: event.pointerId, start: imagePoint(event), previous: crop };
    photo.setPointerCapture(event.pointerId);
    error.hidden = true;
  });

  function updateDrag(event) {
    if (drag?.id !== event.pointerId) return;
    const end = imagePoint(event);
    const width = Math.abs(drag.start.x - end.x);
    const height = Math.abs(drag.start.y - end.y);
    crop = width && height ? {
      x: Math.min(drag.start.x, end.x), y: Math.min(drag.start.y, end.y), width, height,
    } : drag.previous;
    render();
  }

  photo.addEventListener('pointermove', updateDrag);
  photo.addEventListener('pointerup', (event) => {
    if (drag?.id !== event.pointerId) return;
    updateDrag(event);
    drag = null;
  });
  photo.addEventListener('lostpointercapture', (event) => {
    if (drag?.id !== event.pointerId) return;
    crop = drag.previous;
    drag = null;
    render();
  });

  cancel.addEventListener('click', () => closeModalDialog(dialog));
  original.addEventListener('click', () => {
    result = file;
    closeModalDialog(dialog);
  });
  submit.addEventListener('click', async () => {
    processing = true;
    submit.disabled = true;
    original.disabled = true;
    error.hidden = true;
    for (const input of Object.values(inputs)) input.disabled = true;
    try {
      const cropped = await cropImage(file, bitmap, crop);
      if (dialog.open) {
        result = cropped;
        closeModalDialog(dialog);
      }
    } catch {
      if (!dialog.open) return;
      error.hidden = false;
      error.textContent = bi('Could not crop this photo. Try again or search the full photo.', 'تعذّر قصّ الصورة. جرّب مرة أخرى أو ابحث بالصورة كاملة.');
      processing = false;
      original.disabled = false;
      for (const input of Object.values(inputs)) input.disabled = false;
      render();
    }
  });

  render();
  return new Promise((resolve, reject) => {
    document.body.append(dialog);
    try {
      openModalDialog(dialog, { onClose: () => {
        dialog.remove();
        resolve(result);
      } });
    } catch (error) {
      dialog.remove();
      reject(error);
    }
  });
}

export async function choosePhotoCrop(file) {
  const knownType = IMAGE_TYPES.has(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name);
  if (!knownType || !file.size || file.size > MAX_BYTES || !window.HTMLDialogElement?.prototype.showModal) {
    return file;
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    if (bitmap.width * bitmap.height > MAX_PIXELS) return file;
    return await editCrop(file, bitmap);
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}
