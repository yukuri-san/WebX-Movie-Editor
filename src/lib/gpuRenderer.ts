// WebGPU レンダラー（試験的）：framePrep のスプライト列を WebGPU で合成する。
// 未対応環境では attach が false を返し、呼び出し側が従来版へフォールバックする。

import { YmmProject } from './ymm'
import { FramePrep, ImgLike } from './framePrep'

const WGSL = `
struct Uniforms {
  opacity: f32,
  useColor: f32,
  invert: f32,
  pad: f32,
  color1: vec4<f32>,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@vertex
fn vs(@location(0) p: vec2<f32>, @location(1) uv: vec2<f32>) -> VsOut {
  var o: VsOut;
  o.pos = vec4<f32>(p, 0.0, 1.0);
  o.uv = uv;
  return o;
}

fn applyColor(c: vec3<f32>) -> vec3<f32> {
  var col = c * u.color1.x;
  col = (col - vec3<f32>(0.5)) * u.color1.y + vec3<f32>(0.5);
  let lum = dot(col, vec3<f32>(0.213, 0.715, 0.072));
  col = mix(vec3<f32>(lum), col, u.color1.z);
  let cs = cos(u.color1.w);
  let sn = sin(u.color1.w);
  let hm = mat3x3<f32>(
    vec3<f32>(0.213 + cs * 0.787 - sn * 0.213, 0.213 - cs * 0.213 + sn * 0.143, 0.213 - cs * 0.213 - sn * 0.787),
    vec3<f32>(0.715 - cs * 0.715 - sn * 0.715, 0.715 + cs * 0.285 + sn * 0.140, 0.715 - cs * 0.715 + sn * 0.715),
    vec3<f32>(0.072 - cs * 0.072 + sn * 0.928, 0.072 - cs * 0.072 - sn * 0.283, 0.072 + cs * 0.928 + sn * 0.072));
  col = hm * col;
  col = mix(col, vec3<f32>(1.0) - col, u.invert);
  return col;
}

@fragment
fn fs(o: VsOut) -> @location(0) vec4<f32> {
  var t = textureSample(tex, samp, o.uv);
  var rgb = t.rgb;
  if (u.useColor > 0.5 && t.a > 0.001) {
    rgb = applyColor(rgb / t.a) * t.a;
  }
  return vec4<f32>(rgb, t.a) * u.opacity;
}
`

interface TexEntry { tex: GPUTexture; w: number; h: number; used: number }

export class GpuRenderer {
  private device: GPUDevice | null = null
  private context: GPUCanvasContext | null = null
  private canvas: HTMLCanvasElement | null = null
  private pipeline: GPURenderPipeline | null = null
  private sampler: GPUSampler | null = null
  private format: GPUTextureFormat = 'bgra8unorm'
  private texCache = new Map<object, TexEntry>()
  private frameNo = 0
  private prep = new FramePrep()
  failed = false

  isAttachedTo(canvas: HTMLCanvasElement): boolean {
    return this.canvas === canvas && !!this.device && !this.failed
  }

  async attach(canvas: HTMLCanvasElement): Promise<boolean> {
    if (this.canvas === canvas && this.device) return true
    try {
      const gpu = (navigator as Navigator & { gpu?: GPU }).gpu
      if (!gpu) { this.failed = true; return false }
      const adapter = await gpu.requestAdapter()
      if (!adapter) { this.failed = true; return false }
      this.device = await adapter.requestDevice()
      const context = canvas.getContext('webgpu')
      if (!context) { this.failed = true; return false }
      this.format = gpu.getPreferredCanvasFormat()
      context.configure({ device: this.device, format: this.format, alphaMode: 'opaque' })
      this.context = context
      this.canvas = canvas
      this.texCache.clear()
      const module = this.device.createShaderModule({ code: WGSL })
      this.pipeline = this.device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module, entryPoint: 'vs',
          buffers: [{ arrayStride: 16, attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x2' },
            { shaderLocation: 1, offset: 8, format: 'float32x2' },
          ] }],
        },
        fragment: { module, entryPoint: 'fs', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' },
      })
      this.sampler = this.device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
      return true
    } catch {
      this.failed = true
      return false
    }
  }

  private texture(source: ImgLike): GPUTexture | null {
    const device = this.device as GPUDevice
    const w = Math.max(1, source.width), h = Math.max(1, source.height)
    let entry = this.texCache.get(source)
    const dynamicCanvas = source instanceof HTMLCanvasElement && !(source as unknown as { __wmeStatic?: boolean }).__wmeStatic
    if (!entry || entry.w !== w || entry.h !== h) {
      if (entry) entry.tex.destroy()
      const tex = device.createTexture({
        size: { width: w, height: h },
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      })
      entry = { tex, w, h, used: this.frameNo }
      this.texCache.set(source, entry)
      device.queue.copyExternalImageToTexture({ source: source as ImageBitmap | HTMLCanvasElement | OffscreenCanvas }, { texture: tex }, { width: w, height: h })
    } else if (dynamicCanvas) {
      device.queue.copyExternalImageToTexture({ source: source as ImageBitmap | HTMLCanvasElement | OffscreenCanvas }, { texture: entry.tex }, { width: w, height: h })
    }
    entry.used = this.frameNo
    return entry.tex
  }

  draw(project: YmmProject, t: number, images: Map<string, ImgLike>): boolean {
    const device = this.device
    const context = this.context
    if (!device || !context || !this.pipeline || !this.sampler || !this.canvas) return false
    const frame = this.prep.prepare(project, t, images)
    const W = frame.width, H = frame.height
    if (this.canvas.width !== W) this.canvas.width = W
    if (this.canvas.height !== H) this.canvas.height = H
    this.frameNo++
    const encoder = device.createCommandEncoder()
    const view = context.getCurrentTexture().createView()
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view,
        clearValue: { r: 0.063, g: 0.063, b: 0.078, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    })
    pass.setPipeline(this.pipeline)
    const uvs = [0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]
    const order = [0, 1, 2, 0, 2, 3]
    for (const sp of frame.sprites) {
      const tex = this.texture(sp.source)
      if (!tex) continue
      const verts = new Float32Array(24)
      for (let vi = 0; vi < 6; vi++) {
        const ci = order[vi]
        const px = sp.corners[ci * 2], py = sp.corners[ci * 2 + 1]
        verts[vi * 4] = (px / W) * 2 - 1
        verts[vi * 4 + 1] = 1 - (py / H) * 2
        verts[vi * 4 + 2] = uvs[vi * 2]
        verts[vi * 4 + 3] = uvs[vi * 2 + 1]
      }
      const vbuf = device.createBuffer({ size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(vbuf, 0, verts)
      const udata = new Float32Array(8)
      udata[0] = Math.max(0, Math.min(1, sp.opacity))
      udata[1] = sp.color ? 1 : 0
      udata[2] = sp.color ? sp.color.invert : 0
      udata[4] = sp.color ? sp.color.brightness : 1
      udata[5] = sp.color ? sp.color.contrast : 1
      udata[6] = sp.color ? sp.color.saturate : 1
      udata[7] = sp.color ? (sp.color.hueDeg * Math.PI) / 180 : 0
      const ubuf = device.createBuffer({ size: udata.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(ubuf, 0, udata)
      const bind = device.createBindGroup({
        layout: (this.pipeline as GPURenderPipeline).getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: ubuf } },
          { binding: 1, resource: tex.createView() },
          { binding: 2, resource: this.sampler },
        ],
      })
      pass.setVertexBuffer(0, vbuf)
      pass.setBindGroup(0, bind)
      pass.draw(6)
    }
    pass.end()
    device.queue.submit([encoder.finish()])
    if (this.texCache.size > 80) {
      for (const [key, entry] of this.texCache) {
        if (entry.used < this.frameNo) { entry.tex.destroy(); this.texCache.delete(key) }
      }
    }
    return true
  }
}
