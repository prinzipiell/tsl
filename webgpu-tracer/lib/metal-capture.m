// A Node-API addon that captures the process's Metal work to a .gputrace document with MTLCaptureManager. Capture
// needs MTL_CAPTURE_ENABLED=1 in the environment before the process creates its first Metal device.
//
//   xcrun clang -dynamiclib -fobjc-arc -O2 -framework Metal -framework Foundation -framework CoreFoundation \
//     -undefined dynamic_lookup \
//     -o metal-capture.node metal-capture.m
//   const addon = { exports: {} }; process.dlopen(addon, 'metal-capture.node')
//   setInterval(addon.exports.pumpRunLoop, 5) // from before the first Metal device
//   addon.exports.startCapture('/tmp/frame.gputrace'); …; addon.exports.stopCapture()
//
// It also reads the compute pipelines the process builds, which needs no capture:
//
//   addon.exports.watchPipelines() // before the pipelines are built
//   JSON.parse(addon.exports.pipelines()) // { max, pipelines: [{ label, threads }] }
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreFoundation/CoreFoundation.h>
#import <objc/runtime.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The Node-API functions used, resolved from the node binary as the addon loads.
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
#define NAPI_AUTO_LENGTH SIZE_MAX
napi_status napi_create_function(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
napi_status napi_set_named_property(napi_env, napi_value, const char *, napi_value);
napi_status napi_get_cb_info(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
napi_status napi_get_value_string_utf8(napi_env, napi_value, char *, size_t, size_t *);
napi_status napi_get_boolean(napi_env, bool, napi_value *);
napi_status napi_create_string_utf8(napi_env, const char *, size_t, napi_value *);
napi_status napi_throw_error(napi_env, const char *, const char *);

static napi_value boolean(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

static napi_value fail(napi_env env, NSString *message) {
  napi_throw_error(env, NULL, message.UTF8String);
  return NULL;
}

// startCapture(path): captures every command queue of the default device, Dawn's on Apple silicon, into `path`.
static napi_value startCapture(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1;
    napi_value argv[1];
    char path[4096];
    size_t length;
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    if (argc < 1 || napi_get_value_string_utf8(env, argv[0], path, sizeof path, &length) != 0) {
      return fail(env, @"startCapture(path) takes the .gputrace's path");
    }
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    MTLCaptureManager *manager = [MTLCaptureManager sharedCaptureManager];
    if (![manager supportsDestination:MTLCaptureDestinationGPUTraceDocument]) {
      return fail(env, @"Metal capture is off: MTL_CAPTURE_ENABLED=1 wasn't set before the first Metal device");
    }
    MTLCaptureDescriptor *descriptor = [MTLCaptureDescriptor new];
    descriptor.captureObject = device;
    descriptor.destination = MTLCaptureDestinationGPUTraceDocument;
    descriptor.outputURL = [NSURL fileURLWithPath:@(path)];
    NSError *error = nil;
    if (![manager startCaptureWithDescriptor:descriptor error:&error]) {
      return fail(env, [NSString stringWithFormat:@"Metal capture didn't start: %@", error.localizedDescription]);
    }
    return boolean(env, true);
  }
}

// stopCapture(): ends the capture and writes the .gputrace, whole once it returns. False when none was running.
static napi_value stopCapture(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    MTLCaptureManager *manager = [MTLCaptureManager sharedCaptureManager];
    bool capturing = manager.isCapturing;
    if (capturing) [manager stopCapture];
    return boolean(env, capturing);
  }
}

// pumpRunLoop(): runs what waits on the main thread's run loop and dispatch queue, which Node never runs on its own.
static napi_value pumpRunLoop(napi_env env, napi_callback_info info) {
  CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, true);
  return boolean(env, true);
}

// The compute pipelines built since watchPipelines(), each with the source of its kernel. Dawn compiles each kernel for
// its workgroup size, with [[max_total_threads_per_threadgroup(N)]], which caps the threads a threadgroup of it holds, so
// pipelines() compiles each again without it: it then holds fewer than the GPU's most when its threads use many
// registers. GPUs of the Apple9 family (M3) and later allocate registers as threads run, and hold the most for every
// kernel. Dawn builds pipelines on its own threads too.
@interface WebGPUTraceKernel : NSObject
@property NSString *source;
@property MTLCompileOptions *options;
@property NSString *name;
@property MTLFunctionConstantValues *constants;
@property NSString *label;
@end
@implementation WebGPUTraceKernel
@end

static NSObject *guard;
static NSMapTable *sources;   // library → its WebGPUTraceKernel, with source and options
static NSMapTable *functions; // function → its WebGPUTraceKernel, with its name and constants too
static NSMutableArray<WebGPUTraceKernel *> *built;
static id<MTLDevice> watched;
// The original methods. Their results pass through as pointers: a `new…` method returns its object retained, for Dawn
// to release, which ARC would otherwise balance here.
typedef void *(*BuildLibrary)(id, SEL, id, id, void *);
typedef void *(*BuildFunction)(id, SEL, id);
typedef void *(*BuildConstantFunction)(id, SEL, id, id, void *);
typedef void *(*BuildPipeline)(id, SEL, id, NSUInteger, void *, void *);
static BuildLibrary buildLibrary;
static BuildFunction buildFunction;
static BuildConstantFunction buildConstantFunction;
static BuildPipeline buildPipeline;
#define LIBRARY_SELECTOR @selector(newLibraryWithSource:options:error:)
#define FUNCTION_SELECTOR @selector(newFunctionWithName:)
#define CONSTANT_FUNCTION_SELECTOR @selector(newFunctionWithName:constantValues:error:)
#define PIPELINE_SELECTOR @selector(newComputePipelineStateWithDescriptor:options:reflection:error:)

static void *watchedBuildLibrary(id device, SEL selector, id source, id options, void *error) {
  void *result = buildLibrary(device, selector, source, options, error);
  if (result) {
    WebGPUTraceKernel *kernel = [WebGPUTraceKernel new];
    kernel.source = source;
    kernel.options = options;
    @synchronized(guard) {
      [sources setObject:kernel forKey:(__bridge id)result];
    }
  }
  return result;
}

static void keepFunction(id library, void *function, NSString *name, MTLFunctionConstantValues *constants) {
  if (!function) return;
  @synchronized(guard) {
    WebGPUTraceKernel *origin = [sources objectForKey:library];
    if (!origin) return;
    WebGPUTraceKernel *kernel = [WebGPUTraceKernel new];
    kernel.source = origin.source;
    kernel.options = origin.options;
    kernel.name = name;
    kernel.constants = constants;
    [functions setObject:kernel forKey:(__bridge id)function];
  }
}

static void *watchedBuildFunction(id library, SEL selector, id name) {
  void *result = buildFunction(library, selector, name);
  keepFunction(library, result, name, nil);
  return result;
}

static void *watchedBuildConstantFunction(id library, SEL selector, id name, id constants, void *error) {
  void *result = buildConstantFunction(library, selector, name, constants, error);
  keepFunction(library, result, name, constants);
  return result;
}

static void *watchedBuildPipeline(id device, SEL selector, id descriptor, NSUInteger options, void *reflection,
                                  void *error) {
  void *result = buildPipeline(device, selector, descriptor, options, reflection, error);
  if (result) {
    MTLComputePipelineDescriptor *pipeline = descriptor;
    @synchronized(guard) {
      WebGPUTraceKernel *function = [functions objectForKey:pipeline.computeFunction];
      if (function) {
        WebGPUTraceKernel *kernel = [WebGPUTraceKernel new];
        kernel.source = function.source;
        kernel.options = function.options;
        kernel.name = function.name;
        kernel.constants = function.constants;
        kernel.label = pipeline.label ?: @"";
        [built addObject:kernel];
      }
    }
  }
  return result;
}

static IMP replace(Class class, SEL selector, IMP with) {
  Method method = class_getInstanceMethod(class, selector);
  return method ? method_setImplementation(method, with) : NULL;
}

// watchPipelines(): from now on, keeps each compute pipeline the default device builds, with its kernel's source. False
// where it can't, or where registers never hold a threadgroup to fewer threads.
static napi_value watchPipelines(napi_env env, napi_callback_info info) {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    @autoreleasepool {
      id<MTLDevice> device = MTLCreateSystemDefaultDevice();
      if ([device supportsFamily:MTLGPUFamilyApple9]) return;
      id<MTLLibrary> library = [device newLibraryWithSource:@"kernel void k() {}" options:nil error:nil];
      if (!library) return;
      guard = [NSObject new];
      sources = [NSMapTable weakToStrongObjectsMapTable];
      functions = [NSMapTable weakToStrongObjectsMapTable];
      built = [NSMutableArray new];
      watched = device;
      Class libraries = [library class];
      buildFunction = (BuildFunction)replace(libraries, FUNCTION_SELECTOR, (IMP)watchedBuildFunction);
      buildConstantFunction =
          (BuildConstantFunction)replace(libraries, CONSTANT_FUNCTION_SELECTOR, (IMP)watchedBuildConstantFunction);
      buildLibrary = (BuildLibrary)replace([device class], LIBRARY_SELECTOR, (IMP)watchedBuildLibrary);
      buildPipeline = (BuildPipeline)replace([device class], PIPELINE_SELECTOR, (IMP)watchedBuildPipeline);
    }
  });
  return boolean(env, buildLibrary && buildFunction && buildConstantFunction && buildPipeline);
}

// The most threads a threadgroup of `kernel` holds, compiled for a full threadgroup; 0 if it doesn't compile.
static NSUInteger threadsOf(WebGPUTraceKernel *kernel) {
  NSRegularExpression *cap = [NSRegularExpression regularExpressionWithPattern:@"\\[\\[\\s*max_total_threads_per_threadgroup\\s*\\([^)]*\\)\\s*\\]\\]"
                                                                       options:0
                                                                         error:nil];
  NSString *source = [cap stringByReplacingMatchesInString:kernel.source
                                                   options:0
                                                     range:NSMakeRange(0, kernel.source.length)
                                              withTemplate:@""];
  id<MTLLibrary> library = (__bridge_transfer id)buildLibrary(watched, LIBRARY_SELECTOR, source, kernel.options, NULL);
  if (!library) return 0;
  id<MTLFunction> function =
      kernel.constants
          ? (__bridge_transfer id)buildConstantFunction(library, CONSTANT_FUNCTION_SELECTOR, kernel.name,
                                                        kernel.constants, NULL)
          : (__bridge_transfer id)buildFunction(library, FUNCTION_SELECTOR, kernel.name);
  if (!function) return 0;
  MTLComputePipelineDescriptor *descriptor = [MTLComputePipelineDescriptor new];
  descriptor.computeFunction = function;
  id<MTLComputePipelineState> state = (__bridge_transfer id)buildPipeline(
      watched, PIPELINE_SELECTOR, descriptor, MTLPipelineOptionNone, NULL, NULL);
  return state.maxTotalThreadsPerThreadgroup;
}

// pipelines(): the pipelines built so far, each compiled again for a full threadgroup, as JSON: `{ max, pipelines: [{
// label, threads }] }`, `threads` being the most a threadgroup of it holds, and `max` the most this GPU's do.
static napi_value pipelines(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    NSArray<WebGPUTraceKernel *> *kernels;
    @synchronized(guard) {
      kernels = [built copy] ?: @[];
    }
    NSMutableArray *found = [NSMutableArray new];
    for (WebGPUTraceKernel *kernel in kernels) {
      NSUInteger threads = threadsOf(kernel);
      if (threads > 0) [found addObject:@{@"label" : kernel.label, @"threads" : @(threads)}];
    }
    NSUInteger max = watched.maxThreadsPerThreadgroup.width;
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"max" : @(max), @"pipelines" : found}
                                                   options:0
                                                     error:nil];
    napi_value result;
    napi_create_string_utf8(env, json.bytes, json.length, &result);
    return result;
  }
}

static void define(napi_env env, napi_value exports, const char *name, napi_callback callback) {
  napi_value function;
  napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, NULL, &function);
  napi_set_named_property(env, exports, name, function);
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  define(env, exports, "startCapture", startCapture);
  define(env, exports, "stopCapture", stopCapture);
  define(env, exports, "pumpRunLoop", pumpRunLoop);
  define(env, exports, "watchPipelines", watchPipelines);
  define(env, exports, "pipelines", pipelines);
  return exports;
}
