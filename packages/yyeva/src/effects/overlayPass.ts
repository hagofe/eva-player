import {compileProgram, createSeededTexture, deleteProgramBundle, type GlProgramBundle} from '../renderers/glKernel'
import type {EvaDrawable, EvaOverlayQuad} from '../types'

const T2D = 0x0de1,
  RGBA = 0x1908,
  UBYTE = 0x1401,
  ARR = 0x8892
const OVERLAY_VS =
  'attribute vec2 a_pos,a_slotUv,a_maskUv;varying highp vec2 v_s,v_m;void main(){v_s=a_slotUv;v_m=a_maskUv;gl_Position=vec4(a_pos,0.,1.);}'
const OVERLAY_FS =
  'precision mediump float;\n#ifdef GL_FRAGMENT_PRECISION_HIGH\nvarying highp vec2 v_s,v_m;\n#else\nvarying mediump vec2 v_s,v_m;\n#endif\n' +
  'uniform sampler2D u_slot,u_video;' +
  'void main(){vec4 src=texture2D(u_slot,v_s);float a=src.a*texture2D(u_video,v_m).r;gl_FragColor=vec4(src.rgb*a,a);}'

interface SlotEntry {
  texture: WebGLTexture
  version: number
  width: number
  height: number
}
export interface EvaOverlayPass {
  draw(
    overlays: readonly EvaOverlayQuad[],
    videoTex: WebGLTexture,
    dW: number,
    dH: number,
    vW: number,
    vH: number,
  ): void
  reattach(gl: WebGLRenderingContext): boolean
  clearTextures(): void
  pruneTextures(active: ReadonlySet<EvaDrawable>): void
  resetTextures(): void
  destroy(): void
}
const drawableSize = (d: EvaDrawable): readonly [number, number] =>
  'naturalWidth' in d ? [d.naturalWidth || 0, d.naturalHeight || 0] : [d.width || 0, d.height || 0]

export function createOverlayPass(initialGl: WebGLRenderingContext): EvaOverlayPass | null {
  let gl = initialGl,
    bundle: GlProgramBundle | null = null,
    quadBuffer: WebGLBuffer | null = null
  let posLoc = -1,
    slotLoc = -1,
    maskLoc = -1
  const quad = new Float32Array(24),
    textures = new Map<EvaDrawable, SlotEntry>()

  const init = (nextGl: WebGLRenderingContext) => {
    gl = nextGl
    const c = compileProgram(gl, OVERLAY_VS, OVERLAY_FS),
      buf = c ? gl.createBuffer() : null
    if (!c || !buf) {
      if (c) deleteProgramBundle(gl, c)
      return false
    }
    bundle = c
    quadBuffer = buf
    posLoc = gl.getAttribLocation(c.program, 'a_pos')
    slotLoc = gl.getAttribLocation(c.program, 'a_slotUv')
    maskLoc = gl.getAttribLocation(c.program, 'a_maskUv')
    gl.useProgram(c.program)
    gl.uniform1i(gl.getUniformLocation(c.program, 'u_video'), 0)
    gl.uniform1i(gl.getUniformLocation(c.program, 'u_slot'), 1)
    gl.bindBuffer(ARR, quadBuffer)
    gl.bufferData(ARR, quad.byteLength, 0x88e8)
    return true
  }
  const disableExtra = () => {
    if (slotLoc >= 0 && slotLoc !== posLoc) gl.disableVertexAttribArray(slotLoc)
    if (maskLoc >= 0 && maskLoc !== posLoc) gl.disableVertexAttribArray(maskLoc)
  }
  const clearTextures = () => {
    try {
      for (const e of textures.values()) gl.deleteTexture(e.texture)
    } catch {
      /* lost */
    }
    textures.clear()
  }
  const ensureTex = (q: EvaOverlayQuad) => {
    const [dw, dh] = drawableSize(q.drawable)
    if (dw <= 0 || dh <= 0 || ('complete' in q.drawable && !q.drawable.complete)) return null
    const e = textures.get(q.drawable)
    gl.activeTexture(0x84c1)
    if (!e) {
      const tex = createSeededTexture(gl, false)
      if (!tex) return null
      gl.texImage2D(T2D, 0, RGBA, RGBA, UBYTE, q.drawable)
      textures.set(q.drawable, {texture: tex, version: q.version, width: dw, height: dh})
      return tex
    }
    gl.bindTexture(T2D, e.texture)
    if (e.version !== q.version) {
      if (e.width === dw && e.height === dh) gl.texSubImage2D(T2D, 0, 0, 0, RGBA, UBYTE, q.drawable)
      else {
        gl.texImage2D(T2D, 0, RGBA, RGBA, UBYTE, q.drawable)
        e.width = dw
        e.height = dh
      }
      e.version = q.version
    }
    return e.texture
  }
  if (!init(initialGl)) return null

  return {
    draw(overlays, videoTex, dW, dH, vW, vH) {
      if (!bundle || !quadBuffer || !overlays.length || dW <= 0 || dH <= 0 || vW <= 0 || vH <= 0) return
      gl.useProgram(bundle.program)
      gl.bindBuffer(ARR, quadBuffer)
      if (posLoc >= 0) {
        gl.enableVertexAttribArray(posLoc)
        gl.vertexAttribPointer(posLoc, 2, 0x1406, false, 24, 0)
      }
      if (slotLoc >= 0) {
        gl.enableVertexAttribArray(slotLoc)
        gl.vertexAttribPointer(slotLoc, 2, 0x1406, false, 24, 8)
      }
      if (maskLoc >= 0) {
        gl.enableVertexAttribArray(maskLoc)
        gl.vertexAttribPointer(maskLoc, 2, 0x1406, false, 24, 16)
      }
      gl.activeTexture(0x84c0)
      gl.bindTexture(T2D, videoTex)
      gl.enable(0x0be2)
      gl.blendFunc(1, 0x0303)
      for (let i = 0; i < overlays.length; i++) {
        const q = overlays[i],
          [rx, ry, rw, rh] = q.renderFrame,
          [mx, my, mw, mh] = q.outputFrame
        if (rw <= 0 || rh <= 0 || mw <= 0 || mh <= 0 || !ensureTex(q)) continue
        const x0 = (rx / dW) * 2 - 1,
          x1 = ((rx + rw) / dW) * 2 - 1,
          yT = 1 - (ry / dH) * 2,
          yB = 1 - ((ry + rh) / dH) * 2
        const mu0 = mx / vW,
          mu1 = (mx + mw) / vW,
          mvT = my / vH,
          mvB = (my + mh) / vH
        quad[0] = x0
        quad[1] = yB
        quad[2] = 0
        quad[3] = 1
        quad[4] = mu0
        quad[5] = mvB
        quad[6] = x1
        quad[7] = yB
        quad[8] = 1
        quad[9] = 1
        quad[10] = mu1
        quad[11] = mvB
        quad[12] = x0
        quad[13] = yT
        quad[14] = 0
        quad[15] = 0
        quad[16] = mu0
        quad[17] = mvT
        quad[18] = x1
        quad[19] = yT
        quad[20] = 1
        quad[21] = 0
        quad[22] = mu1
        quad[23] = mvT
        gl.bufferSubData(ARR, 0, quad)
        gl.drawArrays(5, 0, 4)
      }
      disableExtra()
      gl.disable(0x0be2)
      gl.activeTexture(0x84c1)
      gl.bindTexture(T2D, null)
      gl.activeTexture(0x84c0)
    },
    reattach(nextGl) {
      textures.clear()
      bundle = quadBuffer = null
      return init(nextGl)
    },
    clearTextures,
    pruneTextures(active) {
      for (const [d, e] of textures)
        if (!active.has(d)) {
          try {
            gl.deleteTexture(e.texture)
          } catch {}
          textures.delete(d)
        }
    },
    resetTextures: () => textures.clear(),
    destroy() {
      clearTextures()
      try {
        disableExtra()
        if (quadBuffer) gl.deleteBuffer(quadBuffer)
        if (bundle) deleteProgramBundle(gl, bundle)
      } catch {}
      bundle = quadBuffer = null
    },
  }
}
