"""stub ``astrbot.api.util``：re-export 桩版宿主数据路径 API。

宿主实源（4.30.3 ``astrbot/api/util/__init__.py``）从
``astrbot.core.utils.astrbot_path`` re-export ``get_astrbot_data_path`` 等；
attachment_service.host_attachments_dir 依赖 ``from astrbot.api.util import
get_astrbot_data_path``（core/attachment_service.py:169），桩包缺该模块会让
媒体帧注册全被跳过（HostStorageUnavailableError）。桩同样 re-export 桩版
``astrbot.core.utils.astrbot_path.get_astrbot_data_path``（数据目录由测试
``set_stub_data_path`` 注入沙盒）。
"""

from astrbot.core.utils.astrbot_path import get_astrbot_data_path

__all__ = ["get_astrbot_data_path"]
