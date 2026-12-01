{
  "targets": [
    {
      "target_name": "undetectable",
      "sources": [
        "src/undetectable.cc"
      ],
      "cflags_cc": [
        "-std=c++17"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": [
            "/std:c++17"
          ]
        }
      }
    }
  ]
}
