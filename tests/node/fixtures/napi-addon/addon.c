/* Minimal Node-API addon for process.dlopen / require('.node') tests. */
#include "node_api.h"
#include <stdint.h>
#include <stdlib.h>

static int attachment_finalizer_calls;

static void AttachmentFinalizer(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    attachment_finalizer_calls++;
    free(data);
}

static napi_value Hello(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value result;
    napi_status st = napi_create_string_utf8(env, "from-napi", NAPI_AUTO_LENGTH, &result);
    if (st != napi_ok) return NULL;
    return result;
}

static napi_value InspectReference(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2], result, value;
    uint32_t count;
    napi_ref ref;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_uint32(env, argv[1], &count) != napi_ok ||
        napi_create_object(env, &result) != napi_ok) return NULL;

    napi_status status = napi_create_reference(env, argv[0], count, &ref);
    if (status != napi_ok) {
        if (napi_create_int32(env, status, &result) != napi_ok) return NULL;
        return result;
    }
    if (napi_get_reference_value(env, ref, &value) != napi_ok ||
        (value && napi_set_named_property(env, result, "initial", value) != napi_ok) ||
        (count && napi_reference_unref(env, ref, &count) != napi_ok) ||
        napi_get_reference_value(env, ref, &value) != napi_ok ||
        (value && napi_set_named_property(env, result, "weak", value) != napi_ok) ||
        napi_reference_ref(env, ref, &count) != napi_ok ||
        napi_create_uint32(env, count, &value) != napi_ok ||
        napi_set_named_property(env, result, "count", value) != napi_ok) result = NULL;
    napi_delete_reference(env, ref);
    return result;
}

#if NAPI_VERSION >= 10
typedef struct {
    napi_env env;
    void *data;
    int calls;
} StringOwner;

static void StringFinalizer(node_api_basic_env env, void *data, void *hint) {
    StringOwner *owner = hint;
    if (!owner->env) free(owner);
    else if (owner->env == env && owner->data == data) owner->calls++;
    else owner->calls = -1;
}

static napi_value ExternalString(napi_env env, bool wide) {
    static char latin1[] = "\xe9\0\xff";
    static char16_t utf16[] = {0xd83d, 0xde00, 0xd800, 0};
    StringOwner *owner = calloc(1, sizeof(*owner));
    if (!owner) return NULL;
    owner->env = env;
    owner->data = wide ? (void *)utf16 : (void *)latin1;
    napi_value value;
    bool copied = false;
    napi_status status = wide
        ? node_api_create_external_string_utf16(env, utf16, NAPI_AUTO_LENGTH,
                                                StringFinalizer, owner, &value, &copied)
        : node_api_create_external_string_latin1(env, latin1, sizeof(latin1) - 1,
                                                 StringFinalizer, owner, &value, &copied);
    bool valid = status == napi_ok && owner->calls == (copied ? 1 : 0);
    if (status != napi_ok || copied) free(owner);
    else owner->env = NULL;
    return valid ? value : NULL;
}

static napi_value StringProperties(napi_env env, napi_callback_info info) {
    (void)info;
    const char key[] = "\xc3\xa9";
    const char16_t wide_key[] = {0x4e2d, 0, 0x6587};
    napi_value result, name, number;
    napi_value latin1 = ExternalString(env, false);
    napi_value utf16 = ExternalString(env, true);
    if (!latin1 || !utf16 || napi_create_object(env, &result) != napi_ok) return NULL;
    if (node_api_create_property_key_latin1(env, key, 2, &name) != napi_ok ||
        napi_set_property(env, result, name, latin1) != napi_ok ||
        node_api_create_property_key_utf8(env, key, NAPI_AUTO_LENGTH, &name) != napi_ok ||
        napi_set_property(env, result, name, utf16) != napi_ok ||
        node_api_create_property_key_utf16(env, wide_key, 3, &name) != napi_ok ||
        node_api_create_property_key_utf8(env, "42", 2, &number) != napi_ok ||
        napi_set_property(env, result, name, number) != napi_ok) return NULL;
    return result;
}

static napi_value BufferView(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3], result = NULL;
    int64_t offset, length;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 3 ||
        napi_get_value_int64(env, argv[1], &offset) != napi_ok ||
        napi_get_value_int64(env, argv[2], &length) != napi_ok) return NULL;
    napi_status status = node_api_create_buffer_from_arraybuffer(env, argv[0], (size_t)offset, (size_t)length, &result);
    if (status == napi_invalid_arg && napi_create_int32(env, status, &result) != napi_ok) return NULL;
    return result;
}
#endif

static napi_value CreateView(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4], result = NULL;
    int32_t type;
    int64_t offset, length;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 4 ||
        napi_get_value_int32(env, argv[0], &type) != napi_ok ||
        napi_get_value_int64(env, argv[2], &offset) != napi_ok ||
        napi_get_value_int64(env, argv[3], &length) != napi_ok) return NULL;
    napi_status status;
    if (type == -1) {
        status = napi_create_dataview(env, (size_t)length, argv[1], (size_t)offset, &result);
    } else {
        napi_typedarray_type actual;
        status = napi_create_typedarray(env, (napi_typedarray_type)type, (size_t)length,
                                        argv[1], (size_t)offset, &result);
        if (status == napi_ok &&
            (napi_get_typedarray_info(env, result, &actual, NULL, NULL, NULL, NULL) != napi_ok ||
             actual != (napi_typedarray_type)type)) return NULL;
    }
    if (status == napi_invalid_arg && napi_create_int32(env, status, &result) != napi_ok) return NULL;
    return result;
}

static napi_value GetViewInfo(napi_env env, napi_callback_info info) {
    size_t argc = 1, length, offset, bytes, capacity;
    napi_value view, result, value, arraybuffer;
    void *data, *buffer_data, *base;
    bool is_buffer, is_dataview, detached;
    if (napi_get_cb_info(env, info, &argc, &view, NULL, NULL) != napi_ok || argc != 1 ||
        napi_is_buffer(env, view, &is_buffer) != napi_ok) return NULL;
    napi_status status = napi_get_buffer_info(env, view, &buffer_data, &bytes);
    if (!is_buffer) {
        if (napi_create_int32(env, status, &result) != napi_ok) return NULL;
        return result;
    }
    if (status != napi_ok || napi_is_dataview(env, view, &is_dataview) != napi_ok) return NULL;
    status = is_dataview
        ? napi_get_dataview_info(env, view, &length, &data, &arraybuffer, &offset)
        : napi_get_typedarray_info(env, view, NULL, &length, &data, &arraybuffer, &offset);
    if (status != napi_ok || napi_is_detached_arraybuffer(env, arraybuffer, &detached) != napi_ok ||
        napi_get_arraybuffer_info(env, arraybuffer, &base, &capacity) != napi_ok ||
        offset > capacity || bytes > capacity - offset || buffer_data != data ||
        (bytes && (!base || data != (uint8_t *)base + offset)) ||
        (detached && (base || data || capacity))) return NULL;
    if (napi_create_object(env, &result) != napi_ok ||
        napi_create_uint32(env, (uint32_t)offset, &value) != napi_ok ||
        napi_set_named_property(env, result, "offset", value) != napi_ok ||
        napi_create_uint32(env, (uint32_t)length, &value) != napi_ok ||
        napi_set_named_property(env, result, "length", value) != napi_ok ||
        napi_create_uint32(env, (uint32_t)bytes, &value) != napi_ok ||
        napi_set_named_property(env, result, "bytes", value) != napi_ok ||
        napi_get_boolean(env, detached, &value) != napi_ok ||
        napi_set_named_property(env, result, "detached", value) != napi_ok ||
        napi_set_named_property(env, result, "buffer", arraybuffer) != napi_ok) return NULL;
    return result;
}

static void ThrowFromCall(napi_env env, napi_value callback, void *context, void *data) {
    (void)callback;
    (void)context;
    (void)data;
    if (env) napi_throw_error(env, NULL, "custom");
}

static void ThrowFromFinalize(napi_env env, void *data, void *hint) {
    (void)data;
    napi_throw_error(env, NULL, hint ? (const char *)hint : "missing context");
}

static void ExecuteWork(napi_env env, void *data) {
    (void)env;
    (void)data;
}

static void ThrowFromComplete(napi_env env, napi_status status, void *data) {
    napi_async_work *work = data;
    napi_delete_async_work(env, *work);
    free(work);
    if (status == napi_ok) napi_throw_error(env, NULL, "complete");
}

static napi_value QueueCallbackErrors(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], name;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_create_string_utf8(env, "errors", NAPI_AUTO_LENGTH, &name) != napi_ok) return NULL;
    if (napi_fatal_exception(env, args[1]) != napi_ok) return NULL;
    for (int mode = 0; mode < 2; mode++) {
        napi_threadsafe_function tsfn;
        if (napi_create_threadsafe_function(env, args[0], NULL, name, 0, 1,
                NULL, mode ? ThrowFromFinalize : NULL, "finalize",
                mode ? ThrowFromCall : NULL, &tsfn) != napi_ok) return NULL;
        napi_status queued = napi_call_threadsafe_function(tsfn, NULL, napi_tsfn_nonblocking);
        if (napi_release_threadsafe_function(tsfn, napi_tsfn_release) != napi_ok ||
            queued != napi_ok) return NULL;
    }
    napi_async_work *work = malloc(sizeof(*work));
    if (!work) return NULL;
    if (napi_create_async_work(env, NULL, name, ExecuteWork, ThrowFromComplete, work, work) != napi_ok) {
        free(work);
        return NULL;
    }
    if (napi_queue_async_work(env, *work) != napi_ok) {
        napi_delete_async_work(env, *work);
        free(work);
    }
    return NULL;
}

/* mode 0 = napi_wrap, mode 1 = napi_add_finalizer. Returns status * 100
 * plus the number of finalizer calls made synchronously by the failed API. */
static napi_value TryFailedAttachment(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    int32_t mode = -1;
    napi_value result;
    napi_status st = napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    if (st != napi_ok || argc != 2) return NULL;
    st = napi_get_value_int32(env, argv[0], &mode);
    if (st != napi_ok) return NULL;

    void *payload = malloc(1);
    if (!payload) return NULL;
    int before = attachment_finalizer_calls;
    if (mode == 0) {
        st = napi_wrap(env, argv[1], payload, AttachmentFinalizer, NULL, NULL);
    } else if (mode == 1) {
        st = napi_add_finalizer(env, argv[1], payload, AttachmentFinalizer, NULL, NULL);
    } else {
        free(payload);
        return NULL;
    }

    int synchronous_calls = attachment_finalizer_calls - before;
    if (st != napi_ok && synchronous_calls == 0) free(payload);
    if (napi_create_int32(env, (int32_t)st * 100 + synchronous_calls, &result) != napi_ok) {
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    static const struct {
        const char *name;
        napi_callback callback;
    } methods[] = {
        {"hello", Hello},
        {"tryFailedAttachment", TryFailedAttachment},
        {"createView", CreateView},
        {"getViewInfo", GetViewInfo},
        {"inspectReference", InspectReference},
        {"queueCallbackErrors", QueueCallbackErrors},
#if NAPI_VERSION >= 10
        {"stringProperties", StringProperties},
        {"bufferView", BufferView},
#endif
    };
    uint32_t version;
    napi_value value;
    if (napi_get_version(env, &version) != napi_ok ||
        napi_create_uint32(env, version, &value) != napi_ok ||
        napi_set_named_property(env, exports, "version", value) != napi_ok ||
        napi_create_string_utf8(env, "cno-napi-fixture", NAPI_AUTO_LENGTH, &value) != napi_ok ||
        napi_set_named_property(env, exports, "tag", value) != napi_ok) return NULL;
    for (size_t index = 0; index < sizeof(methods) / sizeof(methods[0]); index++) {
        if (napi_create_function(env, methods[index].name, NAPI_AUTO_LENGTH,
                                 methods[index].callback, NULL, &value) != napi_ok ||
            napi_set_named_property(env, exports, methods[index].name, value) != napi_ok) return NULL;
    }
    return exports;
}
