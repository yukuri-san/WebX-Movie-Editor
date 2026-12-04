// WebGL レンダラー：framePrep のスプライト列を GPU で合成する。
// 色調補正・色反転はフラグメントシェーダーで処理する。

import { YmmProject } from './ymm'
import { FramePrep, ImgLike, Sprite } from './framePrep'

const VERT = `
attribute vec2 aPos;
attribute vec2 aUv;
varying vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

const FRAG = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform float uOpacity;
uniform float uUseColor;
uniform float uInvert;
uniform vec4 uColor1;
vec3 applyColor(vec3 c) {
  float b = uColor1.x;
  float k = uColor1.y;
  float s = uColor1.z;
  float h = uColor1.w;
  c = c * b;
  c = (c - 0.5) * k + 0.5;
  float lum = dot(c, vec3(0.213, 0.715, 0.072));
  c = mix(vec3(lum), c, s);
  float cs = cos(h);
  float sn = sin(h);
  mat3 hm = mat3(
    0.213 + cs * 0.787 - sn * 0.213, 0.213 - cs * 0.213 + sn * 0.143, 0.213 - cs * 0.213 - sn * 0.787,
    0.715 - cs * 0.715 - sn * 0.715, 0.715 + cs * 0.285 + sn * 0.140, 0.715 - cs * 0.715 + sn * 0.715,
    0.072 - cs * 0.072 + sn * 0.928, 0.072 - cs * 0.072 - sn * 0.283, 0.072 + cs * 0.928 + sn * 0.072);
  c = hm * c;
  c = mix(c, 1.0 - c, uInvert);
  return c;
}
void main() {
  vec4 tex = texture2D(uTex, vUv);
  vec3 rgb = tex.rgb;
  if (uUseColor > 0.5 && tex.a > 0.001) {
    rgb = applyColor(rgb / tex.a) * tex.a;
  }
  gl_FragColor = vec4(rgb, tex.a) * uOpacity;
}
`

interface TexEntry { tex: WebGLTexture; w: number; h: number; used: number }

export class GlRenderer {
  private gl: WebGLRenderingContext | null = null
  private canvas: HTMLCanvasElement | null = null
  private prog: WebGLProgram | null = null
  private aPos = 0
  private aUv = 0
  private uTex: WebGLUniformLocation | null = null
  private uOpacity: WebGLUniformLocation | null = null
  private uUseColor: WebGLUniformLocation | null = null
  private uInvert: WebGLUniformLocation | null = null
  private uColor1: WebGLUniformLocation | null = null
  private vbo: WebGLBuffer | null = null
  private texCache = new Map<object, TexEntry>()
  private frameNo = 0
  private prep = new FramePrep()

  attach(canvas: HTMLCanvasElement): boolean {
    if (this.canvas === canvas && this.gl) return true
    const gl = canvas.getContext('webgl', { alpha: false, antialias: true, preserveDrawingBuffer: true })
    if (!gl) return false
    this.gl = gl
    this.canvas = canvas
    this.texCache.clear()
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type) as WebGLShader
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      return sh
    }
    const prog = gl.createProgram() as WebGLProgram
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT))
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG))
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { this.gl = null; return false }
    this.prog = prog
    this.aPos = gl.getAttribLocation(prog, 'aPos')
    this.aUv = gl.getAttribLocation(prog, 'aUv')
    this.uTex = gl.getUniformLocation(prog, 'uTex')
    this.uOpacity = gl.getUniformLocation(prog, 'uOpacity')
    this.uUseColor = gl.getUniformLocation(prog, 'uUseColor')
    this.uInvert = gl.getUniformLocation(prog, 'uInvert')
    this.uColor1 = gl.getUniformLocation(prog, 'uColor1')
    this.vbo = gl.createBuffer()
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    return true
  }

  private texture(source: ImgLike): WebGLTexture | null {
    const gl = this.gl as WebGLRenderingContext
    const w = source.width, h = source.height
    let entry = this.texCache.get(source)
    if (!entry) {
      const tex = gl.createTexture()
      if (!tex) return null
      entry = { tex, w: 0, h: 0, used: this.frameNo }
      this.texCache.set(source, entry)
    }
    entry.used = this.frameNo
    const dynamicCanvas = source instanceof HTMLCanvasElement && !(source as unknown as { __wmeStatic?: boolean }).__wmeStatic
    if (entry.w !== w || entry.h !== h || dynamicCanvas) {
      gl.bindTexture(gl.TEXTURE_2D, entry.tex)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0)
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source as TexImageSource)
      } catch { return null }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      entry.w = w; entry.h = h
    }
    return entry.tex
  }

  draw(project: YmmProject, t: number, images: Map<string, ImgLike>): boolean {
    const gl = this.gl
    if (!gl || !this.prog || !this.canvas) return false
    if (gl.isContextLost()) return false
    const frame = this.prep.prepare(project, t, images)
    const W = frame.width, H = frame.height
    if (this.canvas.width !== W) this.canvas.width = W
    if (this.canvas.height !== H) this.canvas.height = H
    gl.viewport(0, 0, W, H)
    gl.clearColor(0.063, 0.063, 0.078, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this.prog)
    gl.activeTexture(gl.TEXTURE0)
    gl.uniform1i(this.uTex, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
    gl.enableVertexAttribArray(this.aPos)
    gl.enableVertexAttribArray(this.aUv)
    gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 16, 0)
    gl.vertexAttribPointer(this.aUv, 2, gl.FLOAT, false, 16, 8)
    this.frameNo++
    const uvs = [0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]
    for (const sp of frame.sprites) {
      const tex = this.texture(sp.source)
      if (!tex) continue
      gl.bindTexture(gl.TEXTURE_2D, tex)
      const verts: number[] = []
      const order = [0, 1, 2, 0, 2, 3]
      for (let vi = 0; vi < 6; vi++) {
        const ci = order[vi]
        const px = sp.corners[ci * 2], py = sp.corners[ci * 2 + 1]
        verts.push((px / W) * 2 - 1, 1 - (py / H) * 2, uvs[vi * 2], uvs[vi * 2 + 1])
      }
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW)
      gl.uniform1f(this.uOpacity, Math.max(0, Math.min(1, sp.opacity)))
      if (sp.color) {
        gl.uniform1f(this.uUseColor, 1)
        gl.uniform1f(this.uInvert, sp.color.invert)
        gl.uniform4f(this.uColor1, sp.color.brightness, sp.color.contrast, sp.color.saturate, (sp.color.hueDeg * Math.PI) / 180)
      } else {
        gl.uniform1f(this.uUseColor, 0)
        gl.uniform1f(this.uInvert, 0)
        gl.uniform4f(this.uColor1, 1, 1, 1, 0)
      }
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }
    // 使われなくなったテクスチャを掃除
    if (this.texCache.size > 80) {
      for (const [key, entry] of this.texCache) {
        if (entry.used < this.frameNo) { gl.deleteTexture(entry.tex); this.texCache.delete(key) }
      }
    }
    return true
  }
}
