// Draws the vertices player.wasm produced: solid ones, then see-through ones over them. Both backends
// blend in linear light with four samples a pixel. Vertex layout: `Vertex` in scene.rs.
const STRIDE = 32, SAMPLES = 4

const WGSL = `
struct Ink { @builtin(position) at: vec4f, @location(0) color: vec4f }
@vertex fn vertex(@location(0) at: vec4f, @location(1) color: vec4f) -> Ink { return Ink(at, color); }
@fragment fn fragment(v: Ink) -> @location(0) vec4f { return v.color; }`

async function openGpu(makeCanvas, background) {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null)
  const device = await adapter?.requestDevice().catch(() => null)
  const context = device && makeCanvas().getContext('webgpu')
  return context ? webgpu(device, context, background) : webgl2(makeCanvas(), background)
}

function webgpu(device, context, [r, g, b]) {
  const format = navigator.gpu.getPreferredCanvasFormat(), srgb = `${format}-srgb`
  context.configure({ device, format, viewFormats: [srgb], alphaMode: 'opaque' })
  const module = device.createShaderModule({ code: WGSL })
  const pipeline = (solid) => device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, buffers: [{ arrayStride: STRIDE, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' }, { shaderLocation: 1, offset: 16, format: 'float32x4' }] }] },
    fragment: { module, targets: [{ format: srgb, blend: solid ? undefined : {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
    depthStencil: { format: 'depth32float', depthWriteEnabled: solid, depthCompare: 'less-equal' },
    multisample: { count: SAMPLES },
  })
  const solid = pipeline(true), glass = pipeline(false)
  let buffer, color, depth
  const target = (canvas, format) => device.createTexture({
    size: [canvas.width, canvas.height], sampleCount: SAMPLES, format, usage: GPUTextureUsage.RENDER_ATTACHMENT })
  return {
    backend: 'webgpu', canvas: context.canvas, lost: device.lost,
    draw(bytes, opaque, count) {
      const { canvas } = context
      if (color?.width !== canvas.width || color.height !== canvas.height) {
        color?.destroy(); depth?.destroy()
        color = target(canvas, srgb); depth = target(canvas, 'depth32float')
      }
      if (!buffer || buffer.size < bytes.byteLength) {
        buffer?.destroy()
        buffer = device.createBuffer({ size: Math.max(bytes.byteLength, STRIDE), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      }
      device.queue.writeBuffer(buffer, 0, bytes)
      const encoder = device.createCommandEncoder()
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: color.createView(), resolveTarget: context.getCurrentTexture().createView({ format: srgb }),
          clearValue: { r, g, b, a: 1 }, loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
      })
      pass.setVertexBuffer(0, buffer)
      if (opaque) { pass.setPipeline(solid); pass.draw(opaque) }
      if (count > opaque) { pass.setPipeline(glass); pass.draw(count - opaque, 1, opaque) }
      pass.end()
      device.queue.submit([encoder.finish()])
    },
  }
}

// WebGL2 can't write sRGB to the canvas, so the picture is resolved into an sRGB texture (which
// blends in linear light) and copied out through a shader that encodes it.
function webgl2(canvas, background) {
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, alpha: false })
  if (!gl) throw Error('This browser has neither WebGPU nor WebGL2.')
  const program = (vertex, fragment) => {
    const p = gl.createProgram()
    for (const [type, body] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const s = gl.createShader(type)
      gl.shaderSource(s, `#version 300 es\nprecision highp float;\n${body}`)
      gl.compileShader(s)
      gl.attachShader(p, s)
    }
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw Error(`WebGL2 shader: ${gl.getProgramInfoLog(p)}`)
    return p
  }
  const ink = program(
    'layout(location=0) in vec4 at; layout(location=1) in vec4 color; out vec4 tint;\nvoid main() { tint = color; gl_Position = vec4(at.xy, 2. * at.z - at.w, at.w); }',
    'in vec4 tint; out vec4 pixel;\nvoid main() { pixel = tint; }')
  const encode = program(
    'void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1., 0, 1); }',
    `uniform sampler2D picture; out vec4 pixel;
void main() { vec3 c = texelFetch(picture, ivec2(gl_FragCoord.xy), 0).rgb;
  pixel = vec4(mix(1.055 * pow(c, vec3(1. / 2.4)) - .055, 12.92 * c, lessThanEqual(c, vec3(.0031308))), 1); }`)
  const shapes = gl.createVertexArray(), empty = gl.createVertexArray(), buffer = gl.createBuffer()
  gl.bindVertexArray(shapes)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  for (const i of [0, 1]) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 4, gl.FLOAT, false, STRIDE, i * 16) }
  const samples = gl.createFramebuffer(), resolved = gl.createFramebuffer(), picture = gl.createTexture()
  const color = gl.createRenderbuffer(), depth = gl.createRenderbuffer()
  let width = 0, height = 0
  function resize() {
    ({ width, height } = canvas)
    gl.bindFramebuffer(gl.FRAMEBUFFER, samples)
    for (const [at, store, format] of [[gl.COLOR_ATTACHMENT0, color, gl.SRGB8_ALPHA8], [gl.DEPTH_ATTACHMENT, depth, gl.DEPTH_COMPONENT32F]]) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, store)
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, format, width, height)
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, at, gl.RENDERBUFFER, store)
    }
    gl.bindTexture(gl.TEXTURE_2D, picture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, resolved)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, picture, 0)
  }
  return {
    backend: 'webgl2', canvas, lost: new Promise((done) => canvas.addEventListener('webglcontextlost', done)),
    draw(bytes, opaque, count) {
      if (width !== canvas.width || height !== canvas.height) resize()
      gl.viewport(0, 0, width, height)
      gl.bindFramebuffer(gl.FRAMEBUFFER, samples)
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true)
      gl.clearBufferfv(gl.COLOR, 0, [...background, 1])
      gl.clearBufferfv(gl.DEPTH, 0, [1])
      gl.useProgram(ink)
      gl.bindVertexArray(shapes)
      gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.STREAM_DRAW)
      gl.drawArrays(gl.TRIANGLES, 0, opaque)
      gl.depthMask(false)
      gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.drawArrays(gl.TRIANGLES, opaque, count - opaque)
      gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, samples)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolved)
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.useProgram(encode)
      gl.bindVertexArray(empty)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
  }
}
