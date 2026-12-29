idf_component_register(
    SRCS "test_app_main.c" "test_esp_isotp.c"
    PRIV_REQUIRES unity esp_isotp esp_driver_twai esp_timer
    WHOLE_ARCHIVE
)
