import unittest

import lua_export


def result(*rotations, centers=None):
    centers = centers or [(10, -20)] * len(rotations)
    elements = [
        {"type": "rectangle", "center": {"x": cx, "y": cy}, "size": {"width": 4, "height": 6},
         "rotation": rotation, "color": "#123456", "alpha": 1.0}
        for (cx, cy), rotation in zip(centers, rotations)
    ]
    return {"mode": "fill", "image_size": {"width": 100, "height": 80}, "config": {}, "elements": elements}


class LuaExportTests(unittest.TestCase):
    def test_xy_rotation_is_kept(self):
        text = lua_export.build_lua_export_text(result({"x": 5, "y": 90, "z": 30}))
        self.assertIn("{0, 10.0, 60.0, 4.0, 6.0, 30.0, 1, 255, 5.0, 90.0},", text)
        self.assertIn("image:SetLocalRotation(rotX, rotY, rotZ)", text)

    def test_zero_xy_keeps_eight_fields(self):
        text = lua_export.build_lua_export_text(result({"x": 0, "y": 0, "z": 30}, 45))
        self.assertIn("{0, 10.0, 60.0, 4.0, 6.0, 30.0, 1, 255},", text)
        self.assertIn("{0, 10.0, 60.0, 4.0, 6.0, 45.0, 1, 255},", text)

    def test_y_is_converted_from_top_origin_to_bottom_left(self):
        # 模型 center.y = -screen_y；记录 cy 必须是左下原点 Y 向上。
        text = lua_export.build_lua_export_text(
            result({"z": 0}, {"z": 0}, centers=[(10, 0), (10, -80)])
        )
        self.assertIn("{0, 10.0, 80.0, 4.0, 6.0, 0.0, 1, 255},", text)  # 画布顶部
        self.assertIn("{0, 10.0, 0.0, 4.0, 6.0, 0.0, 1, 255},", text)   # 画布底部
        # 左下原点 -> 父控件中心的换算必须与记录约定配套。
        self.assertIn("local py = (item[3] - IMG_HEIGHT / 2)", text)

    def test_parent_is_sized_to_the_image(self):
        text = lua_export.build_lua_export_text(result({"z": 0}))
        self.assertIn("parent:SetSizeDelta(IMG_WIDTH * scale, IMG_HEIGHT * scale)", text)

    def test_triangle_uses_bbox_center_and_center_pivot(self):
        data = {
            "mode": "fill", "image_size": {"width": 100, "height": 80}, "config": {},
            "elements": [{
                "type": "triangle", "center": {"x": 10, "y": -20},
                "size": {"width": 12, "height": 18},
                "rotation": {"z": 45}, "color": "#123456", "alpha": 1.0,
            }],
        }
        text = lua_export.build_lua_export_text(data)
        self.assertIn("{2, 7.88, 62.12, 12.0, 18.0, 45.0, 1, 255},", text)
        self.assertIn("image:SetPivot(0.5, 0.5)", text)
        self.assertNotIn("1 / 3", text)


if __name__ == '__main__':
    unittest.main()
