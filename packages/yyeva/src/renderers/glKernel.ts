export const CONTEXT_LOST_EVENT = 'webglcontextlost'
const T2D = 0x0de1,
  RGBA = 0x1908,
  UBYTE = 0x1401,
  TEX0 = 0x84c0,
  ARR = 0x8892
const SEED = new Uint8Array(4),
  QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
const ATTRS: WebGLContextAttributes = {
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  preserveDrawingBuffer: false,
  failIfMajorPerformanceCaveat: false,
}
const BASE_VS =
  'attribute vec2 a_pos;uniform vec4 u_rgb,u_alpha;varying highp vec2 r,l;' +
  'void main(){vec2 uv=a_pos*.5+.5;uv.y=1.0-uv.y;r=mix(u_rgb.xy,u_rgb.zw,uv);l=mix(u_alpha.xy,u_alpha.zw,uv);gl_Position=vec4(a_pos,0.,1.);}'
const BASE_FS =
  'precision mediump float;\n#ifdef GL_FRAGMENT_PRECISION_HIGH\nvarying highp vec2 r,l;\n#else\nvarying mediump vec2 r,l;\n#endif\n' +
  'uniform sampler2D u_video;uniform float u_premultiplied,u_static;' +
  'void main(){vec4 c=texture2D(u_video,r);vec3 rgb=c.rgb;float a=u_static>.5?c.a:texture2D(u_video,l).r;gl_FragColor=vec4(u_premultiplied>.5?min(rgb,vec3(a)):rgb*a,a);}'

export interface VideoTextureState {
  texture: WebGLTexture | null
  width: number
  height: number
  hasFrame: boolean
}
export interface GlProgramBundle {
  readonly program: WebGLProgram
  readonly vs: WebGLShader
  readonly fs: WebGLShader
}
export interface GlKernel extends GlProgramBundle {
  readonly canvas: HTMLCanvasElement
  readonly gl: WebGLRenderingContext
  readonly quadBuffer: WebGLBuffer
  readonly videoTex: VideoTextureState
  drawVideo(
    r0: number,
    r1: number,
    r2: number,
    r3: number,
    a0: number,
    a1: number,
    a2: number,
    a3: number,
    premul: boolean,
    tex?: WebGLTexture | null,
  ): void
  drawStatic(tex: WebGLTexture, u0?: number, v0?: number, u1?: number, v1?: number): void
  clear(): void
}
export interface DestroyGlKernelOptions {
  readonly extraTextures?: readonly (WebGLTexture | null | undefined)[]
  readonly alreadyLost?: boolean
  readonly resetCanvasSize?: boolean
}

export function deleteProgramBundle(
  gl: WebGLRenderingContext,
  b: {program?: WebGLProgram | null; vs?: WebGLShader | null; fs?: WebGLShader | null},
): void {
  if (b.program) gl.deleteProgram(b.program)
  if (b.vs) gl.deleteShader(b.vs)
  if (b.fs) gl.deleteShader(b.fs)
}

export function compileProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): GlProgramBundle | null {
  const vs = gl.createShader(0x8b31),
    fs = gl.createShader(0x8b30),
    program = gl.createProgram()
  if (vs && fs && program) {
    gl.shaderSource(vs, vsSrc)
    gl.compileShader(vs)
    gl.shaderSource(fs, fsSrc)
    gl.compileShader(fs)
    if (gl.getShaderParameter(vs, 0x8b81) && gl.getShaderParameter(fs, 0x8b81)) {
      gl.attachShader(program, vs)
      gl.attachShader(program, fs)
      gl.linkProgram(program)
      if (gl.getProgramParameter(program, 0x8b82)) return {program, vs, fs}
    }
  }
  deleteProgramBundle(gl, {program, vs, fs})
  return null
}

export function createSeededTexture(gl: WebGLRenderingContext, seed = true): WebGLTexture | null {
  const tex = gl.createTexture()
  if (!tex) return null
  gl.bindTexture(T2D, tex)
  for (let i = 0; i < 4; i++) gl.texParameteri(T2D, 0x2800 + i, i < 2 ? 0x2601 : 0x812f)
  if (seed) gl.texImage2D(T2D, 0, RGBA, 1, 1, 0, RGBA, UBYTE, SEED)
  return tex
}

export function uploadVideoTexture(
  gl: WebGLRenderingContext,
  s: VideoTextureState,
  v: HTMLVideoElement,
  unit = 0,
): boolean {
  const w = v.videoWidth,
    h = v.videoHeight
  if (!s.texture || v.readyState < 2 || v.seeking || w <= 0 || h <= 0) return false
  gl.activeTexture(TEX0 + unit)
  gl.bindTexture(T2D, s.texture)
  if (s.width !== w || s.height !== h) {
    gl.texImage2D(T2D, 0, RGBA, RGBA, UBYTE, v)
    s.width = w
    s.height = h
  } else gl.texSubImage2D(T2D, 0, 0, 0, RGBA, UBYTE, v)
  return (s.hasFrame = true)
}

export function createGlKernel(canvas: HTMLCanvasElement): GlKernel | null {
  const gl = canvas.getContext('webgl', ATTRS)
  const b = gl ? compileProgram(gl, BASE_VS, BASE_FS) : null
  if (!gl || !b) return null
  const quadBuffer = gl.createBuffer()
  gl.pixelStorei(0x9240, false)
  gl.pixelStorei(0x9241, false)
  gl.activeTexture(TEX0)
  const texture = quadBuffer ? createSeededTexture(gl, true) : null
  if (!quadBuffer || !texture) {
    if (quadBuffer) gl.deleteBuffer(quadBuffer)
    deleteProgramBundle(gl, b)
    return null
  }
  const u = (n: string) => gl.getUniformLocation(b.program, n)
  const posLoc = gl.getAttribLocation(b.program, 'a_pos')
  const rgbLoc = u('u_rgb'),
    alphaLoc = u('u_alpha'),
    premulLoc = u('u_premultiplied'),
    staticLoc = u('u_static')
  gl.useProgram(b.program)
  gl.bindBuffer(ARR, quadBuffer)
  gl.bufferData(ARR, QUAD, 0x88e4)
  gl.uniform1i(u('u_video'), 0)
  const videoTex: VideoTextureState = {texture, width: 0, height: 0, hasFrame: false}
  const drawVideo = (
    r0: number,
    r1: number,
    r2: number,
    r3: number,
    a0: number,
    a1: number,
    a2: number,
    a3: number,
    p: boolean,
    t?: WebGLTexture | null,
    s = 0,
  ) => {
    const tex = t === undefined ? videoTex.texture : t
    if (!tex) return
    gl.useProgram(b.program)
    gl.bindBuffer(ARR, quadBuffer)
    if (posLoc >= 0) {
      gl.enableVertexAttribArray(posLoc)
      gl.vertexAttribPointer(posLoc, 2, 0x1406, false, 0, 0)
    }
    gl.activeTexture(TEX0)
    gl.bindTexture(T2D, tex)
    gl.uniform4f(rgbLoc, r0, r1, r2, r3)
    gl.uniform4f(alphaLoc, a0, a1, a2, a3)
    gl.uniform1f(premulLoc, p ? 1 : 0)
    gl.uniform1f(staticLoc, s)
    gl.drawArrays(5, 0, 4)
  }
  return {
    canvas,
    gl,
    quadBuffer,
    videoTex,
    ...b,
    drawVideo,
    drawStatic: (t, u0 = 0, v0 = 0, u1 = 1, v1 = 1) => drawVideo(u0, v0, u1, v1, 0, 0, 1, 1, false, t, 1),
    clear: () => {
      gl.clearColor(0, 0, 0, 0)
      gl.clear(0x4000)
    },
  }
}

export function destroyGlKernel(k: GlKernel, o: DestroyGlKernelOptions = {}): Promise<void> {
  const {gl, canvas: c, videoTex: vt} = k
  try {
    gl.bindTexture(T2D, null)
    if (vt.texture) {
      gl.deleteTexture(vt.texture)
      vt.texture = null
    }
    if (o.extraTextures) for (const t of o.extraTextures) if (t) gl.deleteTexture(t)
    gl.bindBuffer(ARR, null)
    gl.deleteBuffer(k.quadBuffer)
    gl.useProgram(null)
    deleteProgramBundle(gl, k)
    k.clear()
  } catch {
    /* lost */
  }
  vt.width = vt.height = 0
  vt.hasFrame = false
  if (o.resetCanvasSize !== false) c.width = c.height = 0
  let ext: WEBGL_lose_context | null = null
  if (!o.alreadyLost)
    try {
      ext = gl.getExtension('WEBGL_lose_context')
    } catch {
      /* ignore */
    }
  return !ext
    ? Promise.resolve()
    : new Promise(r => {
        const done = () => {
          clearTimeout(tm)
          c.removeEventListener?.(CONTEXT_LOST_EVENT, done)
          r()
        }
        const tm = setTimeout(done, 80)
        c.addEventListener?.(CONTEXT_LOST_EVENT, done)
        if (c.style) c.style.visibility = 'hidden'
        try {
          ext.loseContext()
        } catch {
          done()
        }
      })
}
