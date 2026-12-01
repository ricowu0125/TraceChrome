#include <node.h>
#include <v8.h>

namespace undetectable {

using v8::Boolean;
using v8::Context;
using v8::DontDelete;
using v8::DontEnum;
using v8::EscapableHandleScope;
using v8::Function;
using v8::FunctionCallbackInfo;
using v8::Integer;
using v8::Isolate;
using v8::Local;
using v8::Name;
using v8::NewStringType;
using v8::Null;
using v8::Object;
using v8::ObjectTemplate;
using v8::PropertyAttribute;
using v8::ReadOnly;
using v8::String;
using v8::Symbol;
using v8::Undefined;
using v8::Value;

Local<String> Str(Isolate* isolate, const char* value) {
  return String::NewFromUtf8(isolate, value, NewStringType::kNormal)
      .ToLocalChecked();
}

bool Define(Local<Context> context,
            Local<Object> object,
            Local<Name> key,
            Local<Value> value,
            PropertyAttribute attributes) {
  return object->DefineOwnProperty(context, key, value, attributes).FromMaybe(false);
}

void ReturnNull(const FunctionCallbackInfo<Value>& args) {
  args.GetReturnValue().Set(Null(args.GetIsolate()));
}

void CreateHTMLAllCollection(const FunctionCallbackInfo<Value>& args) {
  Isolate* isolate = args.GetIsolate();
  EscapableHandleScope scope(isolate);
  Local<Context> context = isolate->GetCurrentContext();

  Local<ObjectTemplate> templ = ObjectTemplate::New(isolate);
  templ->MarkAsUndetectable();
  templ->SetCallAsFunctionHandler(ReturnNull);

  Local<Object> object;
  if (!templ->NewInstance(context).ToLocal(&object)) {
    return;
  }

  const PropertyAttribute readonly_permanent =
      static_cast<PropertyAttribute>(ReadOnly | DontDelete);
  const PropertyAttribute hidden_readonly_permanent =
      static_cast<PropertyAttribute>(ReadOnly | DontEnum | DontDelete);

  Define(context, object, Str(isolate, "length"), Integer::New(isolate, 0),
         readonly_permanent);

  Local<Function> item = Function::New(context, ReturnNull).ToLocalChecked();
  item->SetName(Str(isolate, "item"));
  Define(context, object, Str(isolate, "item"), item, DontEnum);

  Local<Function> named_item = Function::New(context, ReturnNull).ToLocalChecked();
  named_item->SetName(Str(isolate, "namedItem"));
  Define(context, object, Str(isolate, "namedItem"), named_item, DontEnum);

  // Makes Object.prototype.toString.call(value) look like the browser object.
  Define(context, object, Symbol::GetToStringTag(isolate),
         Str(isolate, "HTMLAllCollection"), hidden_readonly_permanent);

  args.GetReturnValue().Set(scope.Escape(object));
}

void IsUndetectable(const FunctionCallbackInfo<Value>& args) {
  Isolate* isolate = args.GetIsolate();

  if (args.Length() < 1 || !args[0]->IsObject()) {
    args.GetReturnValue().Set(Boolean::New(isolate, false));
    return;
  }

  args.GetReturnValue().Set(
      Boolean::New(isolate, args[0].As<Object>()->IsUndetectable()));
}

void Init(Local<Object> exports) {
  NODE_SET_METHOD(exports, "createHTMLAllCollection", CreateHTMLAllCollection);
  NODE_SET_METHOD(exports, "isUndetectable", IsUndetectable);
}

NODE_MODULE(NODE_GYP_MODULE_NAME, Init)

}  // namespace undetectable
